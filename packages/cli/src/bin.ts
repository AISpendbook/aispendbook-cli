#!/usr/bin/env node
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { packageVersion, runCli } from "./cli.js";
import { fetchHttp, NodeFileSystem, processOutput, realSleeper, systemClock } from "./node-impl.js";
import { CatalogPriceBook, loadPriceFile } from "./pricing.js";
import { HttpComparisonPoster, HttpUploader } from "./sync.js";

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  home: homedir(),
  fs: new NodeFileSystem(),
  clock: systemClock,
  uploader: new HttpUploader(fetchHttp, realSleeper, systemClock),
  poster: new HttpComparisonPoster(fetchHttp),
  // The build copies packages/savings-skill/skill next to this file.
  skillSourceDir: fileURLToPath(new URL("./skill/", import.meta.url)),
  prices: new CatalogPriceBook(loadPriceFile()),
  output: processOutput,
  stdin: process.stdin,
  stdout: process.stdout,
  version: packageVersion(),
});
process.exitCode = code;
