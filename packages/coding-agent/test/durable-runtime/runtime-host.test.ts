import { createBaselineSession } from "./baseline-session.js";
import { runtimeHostContract } from "./runtime-host-contract.js";

runtimeHostContract("RuntimeHost / Pi Durable", createBaselineSession);
