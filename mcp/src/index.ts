#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApi } from './api.js';
import { createServer } from './server.js';

/**
 * stdio entry point. The chess server must be running; its address comes from
 * `CHESS_URL` (default http://127.0.0.1:8960).
 */
const api = createApi(process.env.CHESS_URL ?? 'http://127.0.0.1:8960');
await createServer(api).connect(new StdioServerTransport());
