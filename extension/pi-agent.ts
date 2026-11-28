import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { Dispatcher } from "./dispatcher";

import { handleAppendText, handleInit, handlePing } from "./commands";
import { listenRegisterEventInterest } from "./events";

let dispatcher: Dispatcher | null = null;
const dispatcherKey = Symbol.for("pi-agent.dispatcher");

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (event, ctx) => {
		if (!dispatcher) {
			dispatcher = new Dispatcher(pi, ctx);

			// register command handlers
			dispatcher.setHandler("init", handleInit);
			dispatcher.setHandler("ping", handlePing);
			dispatcher.setHandler("append_text", handleAppendText);

			dispatcher.addListener("register_event_interest", listenRegisterEventInterest);
		} else {
			// on new session with existing dispatcher, update the extension api & context
			// and then re-register tools
			dispatcher.update(pi, ctx);
			dispatcher.initSession();
		}
		Reflect.set(globalThis, dispatcherKey, dispatcher);
	});

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason === "quit" || event.reason === "reload") {
			dispatcher?.cleanup();
			if (Reflect.get(globalThis, dispatcherKey) === dispatcher) {
				Reflect.deleteProperty(globalThis, dispatcherKey);
			}
		}
	});
}
