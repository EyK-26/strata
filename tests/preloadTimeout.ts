import { setDefaultTimeout } from 'bun:test';

// Many tests start a compiler, a database or a command. The five seconds of Bun are then a
// measure of how busy the machine is, not of the code; a hanging test still ends here.
setDefaultTimeout(120_000);
