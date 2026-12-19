#!/usr/bin/env node
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { httpAuthorizationServer } from "./auth.js";
import { packageVersion, runCli } from "./cli.js";
import { detectCommand, setCommand } from "./command.js";
import {
  fetchHttp, LoopbackReceiver, NodeFileSystem, nodeRunner, NodeSqliteReader, processOutput, realSleeper, systemClock, SystemBrowserOpener,
} from "./node-impl.js";
import { CatalogPriceBook, loadPriceFile } from "./pricing.js";
import { HttpComparisonPoster, HttpUploader } from "./sync.js";
import { runTui } from "./tui.js";
import { HttpWorkspaceApi } from "./workspace.js";

setCommand(detectCommand(process.env, process.argv[1]));

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  home: homedir(),
  fs: new NodeFileSystem(),
  sqlite: new NodeSqliteReader(),
  clock: systemClock,
  uploader: new HttpUploader(fetchHttp, realSleeper, systemClock),
  poster: new HttpComparisonPoster(fetchHttp),
  workspace: new HttpWorkspaceApi(fetchHttp),
  authServer: httpAuthorizationServer(fetchHttp),
  receiver: new LoopbackReceiver(),
  opener: new SystemBrowserOpener(),
  // The build copies packages/savings-skill/skill next to this file.
  skillSourceDir: fileURLToPath(new URL("./skill/", import.meta.url)),
  prices: new CatalogPriceBook(loadPriceFile()),
  output: processOutput,
  stdin: process.stdin,
  stdout: process.stdout,
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  tui: (app, login) => runTui(app, process.stdin, process.stdout, login),
  version: packageVersion(),
  runner: nodeRunner,
  platform: process.platform,
});
process.exitCode = code;
