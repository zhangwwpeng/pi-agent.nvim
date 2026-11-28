import { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { CommandHandler, PiCommand, PiCommands } from "./commands";
import { EventListener } from "./events";
import { NvimCommandResults, NvimCommands, NvimEvent, NvimEvents } from "./extern";
import { createConnection, Socket } from "net";
import { isAbsolute } from "node:path";
import { registerTools } from "./tools";

const CONNECT_TIMEOUT_MS = 2500;
/** Errors that mean "the peer is not ready yet" — worth a bounded in-command retry. */
const TRANSIENT_CONNECT_ERROR = /ECONNRESET|ECONNREFUSED|closed before pi-agent init/i;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type ConnectResult = { ok: true } | { ok: false; error: string };

type Message = {
	correlation_id: number;
	type: "command" | "event";
	name: string;
	data: unknown;
};

export type EventData = {
	registeredListeners: Set<string>;
	blockingListeners: Map<string, boolean>;
};

export class Dispatcher {
	private handlers = new Map<keyof PiCommands, CommandHandler<keyof PiCommands>>();

	private listeners = new Map<keyof NvimEvents, EventListener<keyof NvimEvents>[]>();

	public pi: ExtensionAPI;
	public ctx: ExtensionContext;
	private client: Socket | null = null;
	private socketPath: string | null = null;
	private nextId = 100;
	private initData?: PiCommand<"init">["data"];

	public eventData: EventData = {
		registeredListeners: new Set(),
		blockingListeners: new Map(),
	};

	constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
		this.pi = pi;
		this.ctx = ctx;
	}

	update(pi: ExtensionAPI, ctx: ExtensionContext) {
		this.pi = pi;
		this.ctx = ctx;
	}

	setInitData(data: PiCommand<"init">["data"]) {
		this.initData = data;
	}

	initSession() {
		if (!this.initData) {
			return;
		}

		registerTools(this, this.initData.enabled_tools);
	}

	isReady(path?: string): boolean {
		return (path === undefined || path === this.socketPath)
			&& this.initData != null && this.client != null && !this.client.destroyed && !this.client.closed;
	}

	cleanup() {
		this.client?.destroy();
		this.client = null;
		this.initData = undefined;
	}

	async connect(absPath: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<ConnectResult> {
		if (!isAbsolute(absPath)) {
			return { ok: false, error: "Socket path must be absolute" };
		}

		// Already connected to this very socket: nothing to do. Without this guard a
		// second /neovide would destroy the live client and then be bounced by the
		// single-client server (ECONNRESET), which looks like "not connected at all".
		if (this.isReady(absPath)) {
			return { ok: true };
		}

		// The previous client's close may not have reached the server yet, so a fresh
		// connection can be refused for a moment. Keep this in the foreground: bounded
		// attempts, no background redial.
		let last: ConnectResult = { ok: false, error: "connect() did not run" };
		for (let attempt = 0; attempt < 3; attempt++) {
			if (attempt > 0) await sleep(200);
			last = await this.connectOnce(absPath, timeoutMs);
			if (last.ok) return last;
			if (!TRANSIENT_CONNECT_ERROR.test(last.error)) return last;
		}
		return last;
	}

	private async connectOnce(absPath: string, timeoutMs: number): Promise<ConnectResult> {
		this.cleanup();
		this.socketPath = absPath;
		let client: Socket;
		try {
			client = createConnection({ path: this.socketPath });
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		this.client = client;

		return new Promise((resolve) => {
			let settled = false;
			const finish = (result: ConnectResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				resolve(result);
			};
			const fail = (error: string) => {
				if (this.client === client) this.cleanup();
				finish({ ok: false, error });
			};
			const timeout = setTimeout(
				() => fail("Timed out waiting for pi-agent init"),
				Math.min(CONNECT_TIMEOUT_MS, timeoutMs),
			);
			client.on("error", (error) => {
				if (settled && this.client === client) {
					this.ctx.ui.notify(`[pi-agent] Socket error: ${error.message}`);
				}
				fail(error.message);
			});
			client.once("close", () => fail("Socket closed before pi-agent init completed"));

			let buffer = "";
			client.setEncoding("utf8");
			client.on("data", (chunk: string) => {
				if (this.client !== client) return;
				buffer += chunk;
				let nl: number;
				while ((nl = buffer.indexOf("\n")) !== -1) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					let msg: unknown;
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}

					if (!settled && this.isCommand(msg) && msg.name === "init") {
						void this.handleCommand(msg).then((error) => {
							if (error !== undefined) fail(error);
							else if (this.client === client && this.isReady()) finish({ ok: true });
						});
					} else {
						this.dispatch(msg);
					}
				}
			});
		});
	}

	sendData(data: Message) {
		if (!this.isReady()) {
			return;
		}

		// lsp complains but this shouldn't be null because the guard above
		this.client?.write(JSON.stringify(data) + "\n");
	}

	setHandler<K extends keyof PiCommands>(name: K, handler: CommandHandler<K>) {
		this.handlers.set(name, handler as CommandHandler<keyof PiCommands>);
	}

	addListener<K extends keyof NvimEvents>(name: K, listener: EventListener<K>) {
		let arr = this.listeners.get(name);

		if (arr === undefined) {
			arr = [];
			this.listeners.set(name, arr);
		}

		arr.push(listener as EventListener<keyof NvimEvents>);

		return () => {
			const current = this.listeners.get(name);
			if (current !== undefined) {
				const idx = current.indexOf(listener as EventListener<keyof NvimEvents>);
				if (idx !== -1) {
					current.splice(idx, 1);
				}
				if (current.length === 0) {
					this.listeners.delete(name);
				}
			}
		};
	}

	newCorrelationId() {
		const nextId = this.nextId;
		this.nextId += 1;
		return nextId;
	}

	async waitForEvent<K extends keyof NvimEvents>(
		name: K,
		predicate: (event: NvimEvents[K]) => boolean,
		timeout: number = 2500,
	): Promise<NvimEvents[K]> {
		let timeoutId: NodeJS.Timeout;
		let unsubscribe: () => void;

		return new Promise((resolve, reject) => {
			if (timeout != 0) {
				timeoutId = setTimeout(() => {
					reject(new Error(`timed out in waitForEvent '${name}'`));
				}, timeout);
			}

			unsubscribe = this.addListener(name, (_, data: NvimEvents[K]) => {
				if (predicate(data)) {
					resolve(data);
				}
			});
		}).finally(() => {
			try {
				unsubscribe();
			} catch {
				//
			}

			if (timeoutId != null) {
				clearTimeout(timeoutId);
			}
		}) as Promise<NvimEvents[K]>;
	}

	async sendCommand<K extends keyof NvimCommands>(name: K, data: NvimCommands[K]): Promise<NvimCommandResults[K]> {
		if (!this.isReady()) {
			throw new Error("Not connected to Neovim");
		}

		const correlationId = this.newCorrelationId();

		this.sendData({
			type: "command",
			name: name,
			correlation_id: correlationId,
			data: data,
		});

		return Promise.race([
			this.waitForEvent("command_success", (data) => data.correlation_id === correlationId),
			this.waitForEvent("command_failure", (data) => data.correlation_id === correlationId).then((data) => {
				throw new Error(data.error);
			}),
		]).then((data) => data.value);
	}

	sendEvent(name: string, data: unknown) {
		if (!this.isReady()) {
			return;
		}

		// events are fire-and-forget
		this.sendData({
			type: "event",
			name: name,
			correlation_id: this.newCorrelationId(),
			data: data,
		});
	}

	async handleCommand<K extends keyof PiCommands>(command: PiCommand<K>) {
		if (command.name !== "init" && !this.isReady()) {
			return;
		}

		let value;

		try {
			const handler = this.handlers.get(command.name);
			if (handler == undefined) {
				throw new Error(`Unknown command: ${command.name}`);
			}

			value = await handler(this, command.data);
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			this.sendData({
				type: "event",
				name: "command_failure",
				correlation_id: command.correlation_id,
				data: {
					correlation_id: command.correlation_id,
					error,
				},
			});
			return error;
		}

		this.sendData({
			type: "event",
			name: "command_success",
			correlation_id: command.correlation_id,
			data: { correlation_id: command.correlation_id, value: value },
		});
	}

	handleEvent<K extends keyof NvimEvents>(event: NvimEvent<K>) {
		if (!this.isReady()) {
			return;
		}

		const listeners = this.listeners.get(event.name) ?? [];

		for (const listener of listeners) {
			try {
				listener(this, event.data);
			} catch (e) {
				this.ctx.ui.notify(
					`[pi-agent] Listener for event '${event.name}' threw: ${e instanceof Error ? e.message : String(e)}`,
				);
				continue;
			}
		}
	}

	isCommand(msg: unknown): msg is PiCommand {
		return msg != null && typeof msg == "object" && "type" in msg && msg.type === "command";
	}

	isEvent(msg: unknown): msg is NvimEvent {
		return msg != null && typeof msg == "object" && "type" in msg && msg.type === "event";
	}

	dispatch(msg: unknown) {
		if (this.isCommand(msg)) {
			this.handleCommand(msg).catch((e) => {
				this.ctx.ui.notify(`Handler for command '${msg.name}' threw: ${e instanceof Error ? e.message : String(e)}`);
			});
		} else if (this.isEvent(msg)) {
			this.handleEvent(msg);
		}
	}
}
