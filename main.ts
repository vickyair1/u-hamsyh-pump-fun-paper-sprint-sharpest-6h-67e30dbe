// Entrypoint for the Estuary Rider bot.
// This module only connects the strategy instance to the replay harness;
// all trading decisions live inside the strategy itself.
import { runBot } from './vendor/makefun-bot.ts';
import { EstuaryRider } from './strategy.ts';

// Single long-lived strategy instance for the whole replay session,
// so its internal state persists across batches.
const rider = new EstuaryRider();

// Thin adapter: forward each harness batch straight to the strategy
// and hand its orders back unchanged.
const handleBatch = (currentState, incomingBatch) =>
  rider.onBatch(currentState, incomingBatch);

await runBot({ onBatch: handleBatch });
