/**
 * [UX-02 #21] Production static entrypoint for /player/.
 * Intentionally has zero dev hooks, fixture queries or /metrics reporting.
 */

import { mount } from "./app.mjs";

mount({});
