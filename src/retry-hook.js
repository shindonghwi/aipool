#!/usr/bin/env node
import { retryHook } from './claude-retry.js';

let input = '';
for await (const chunk of process.stdin) input += chunk;
let code = 0;
try { code = await retryHook(JSON.parse(input)); } catch { /* fail closed */ }
process.exit(code);
