import { z } from "zod";
// The page's CSP forbids eval. Zod 4 probes for it (new Function) to compile
// faster validators; the probe is caught, but Chrome still reports a CSP issue.
// jitless skips the probe and uses the normal validator.
//
// This must run before any schema module is evaluated, and ES modules run their
// imports in order, so main.ts imports this file FIRST. Setting it in main.ts's
// own body is too late: the shared schemas are built while main.ts's imports load.
z.config({ jitless: true });
