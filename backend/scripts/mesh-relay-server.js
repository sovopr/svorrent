#!/usr/bin/env node
// Standalone zero-knowledge E2EE Relay Server for Svorrent Device Mesh.
// Usage: PORT=51595 HOST=0.0.0.0 node backend/scripts/mesh-relay-server.js
import { MeshRelayServer } from '../lib/mesh-relay.js';

const port = Number(process.env.PORT) || 51595;
const host = process.env.HOST || '0.0.0.0';

const relay = new MeshRelayServer({ port, host });
const boundPort = await relay.start();
console.log(`[svorrent-relay] Blind E2EE relay listening on http://${host}:${boundPort}`);

const shutdown = async () => {
  await relay.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
