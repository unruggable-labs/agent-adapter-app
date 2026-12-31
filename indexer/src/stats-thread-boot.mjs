// The stats thread's way in (stats-aside.ts). A thread doesn't get the TypeScript loader the
// process was started with: on Node 22 it loaded the thread's own file and none of what that
// imports, whether the process's arguments were passed on or tsx was named again (tried on the
// box, 31 Dec 2026). Registered here, by the thread itself, it does - on Node 22 and 24 alike.
import { register } from "tsx/esm/api";

register();
await import("./stats-thread.ts");
