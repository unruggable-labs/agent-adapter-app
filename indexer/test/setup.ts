import { setSafeFetchTransport } from "../src/safefetch.js";

// Outside documents and pictures are fetched through safefetch.ts, whose own transport resolves
// the host and connects to it. Tests use made-up hosts and a stubbed global fetch, so here the
// transport is whatever `fetch` is when the call is made. safefetch.test.ts puts the real one back.
setSafeFetchTransport((url, init) => fetch(url.href, { ...init, redirect: "manual" }));

// Tests write a row and read it back through another connection in the same instant: a reader
// asks whether the file has changed every time, not every tenth of a second (statements.ts).
import { setFreshnessInterval } from "../src/statements.js";
setFreshnessInterval(0);
