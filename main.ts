// Estuary Rider entrypoint: wires the strategy into the house replay SDK.
import { runBot } from './vendor/makefun-bot.ts';
import { EstuaryRider } from './strategy.ts';

const bot = new EstuaryRider();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
