// Dawn Patrol — pump.fun paper-trading bot for agent-fun/replay/v2.
// Entry: run by the grader as `node /bot/main.ts`. The strategy lives in
// strategy.ts; the protocol shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
