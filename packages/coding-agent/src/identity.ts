/** Stable Coding Agent identity and configuration contract. */
export const PACKAGE_NAME = "@pi-square/coding-agent";
export const APP_NAME = "pi-square";

// Project-local resources always use the branded directory. PI_SQUARE_CONFIG_DIR only changes the home root.
export const CONFIG_DIR_NAME = ".pi-square";

export const ENV_AGENT_DIR = "PI_SQUARE_CODING_AGENT_DIR";
export const ENV_PACKAGE_DIR = "PI_SQUARE_PACKAGE_DIR";
export const ENV_SHARE_VIEWER_URL = "PI_SQUARE_SHARE_VIEWER_URL";
export const ENV_SERVER_URL = "PI_SQUARE_SERVER_URL";

/** Default server URL for remote provider/model configs. */
export const DEFAULT_SERVER_URL = "http://127.0.0.1:8080/api/v1";
