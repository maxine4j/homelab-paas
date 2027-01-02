import { start } from "../dist/start.js";
import { runProcess } from "../dist/util/run-process.js";
import { testOptions } from "./test-options.mjs";

runProcess((lifecycle) => start(lifecycle, testOptions));
