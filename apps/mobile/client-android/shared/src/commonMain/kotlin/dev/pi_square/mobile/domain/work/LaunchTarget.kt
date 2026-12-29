package dev.pi_square.mobile.domain.work

/**
 * Where the app opens when started from outside it: a home screen shortcut or the quick
 * settings tile. Each is named by an intent action, so the system can pin it.
 */
enum class LaunchTarget(val action: String) {
    NewSession("dev.pi_square.mobile.action.NEW_SESSION"),
    TaskBoard("dev.pi_square.mobile.action.TASK_BOARD"),
    RemoteControl("dev.pi_square.mobile.action.REMOTE_CONTROL"),
    ;

    companion object {
        fun fromAction(action: String?): LaunchTarget? = entries.firstOrNull { it.action == action }
    }
}
