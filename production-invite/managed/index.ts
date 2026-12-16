// Production candidate. Externally disabled unless explicitly enabled.
import { makeProductionHandler } from './runtime.mjs';
Deno.serve(makeProductionHandler(Deno.env));
