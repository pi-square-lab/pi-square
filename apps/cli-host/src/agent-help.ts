import { APP_NAME, CONFIG_DIR_NAME } from "@pi-square/coding-agent/config";
import chalk from "chalk";

export function printAgentHelp(): void {
	console.log(`${chalk.bold(APP_NAME)} - Durable text agent

${chalk.bold("Usage:")}
  ${APP_NAME} [options] [messages...]

${chalk.bold("Options:")}
  --provider <name>              Select a configured provider with --model
  --model <id>                   Select a configured text model or provider/id
  --api-key <key>                Runtime API key (prefer protected settings)
  --mode <mode>                  text (default), json, or rpc
  --print, -p                    Read a prompt or piped input, then exit
  --continue, -c                 Reopen the latest authorized Durable session
  --session <path>               Reopen a registered session.sqlite path
  --session-dir <dir>            Canonical absolute root (empty on first use)
  --cwd <dir>                    Confirm the current directory; does not change it
  --list-models [search]         List available models
  --enable-host-bridge           IM text RPC with --scenario im-claw
  --offline                      Disable startup network operations
  --help, -h                     Show this help
  --version, -v                  Show the version number

${chalk.bold("Examples:")}
  ${APP_NAME} --model provider/model -p "Summarize this paragraph: ..."
  ${APP_NAME} --continue "What did we discuss?"

PI_SQUARE_HOME selects the product root (default: ~/${CONFIG_DIR_NAME}).
Agent configuration is always stored in its agent subdirectory.
Only the bundled Host and Worker run. Old sessions, external extensions, local
commands and file arguments are not available on this text entry.`);
}
