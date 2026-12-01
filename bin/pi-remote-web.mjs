#!/usr/bin/env node
import { main } from '../src/cli.mjs';

main().catch(error => {
  console.error(`pi-remote-web: ${error.code === 'EEXIST' ? 'Config already exists; refusing to overwrite it.' : error.message}`);
  process.exitCode = 1;
});
