import { toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Session } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** Pi 会缓存关闭拒绝。只有抵达底层关闭且已排空读操作，才可以单独重试原句柄。 */
class WriterDatabase extends NodeSqliteDatabase {
	closeFailed = false;

	override async close() {
		try {
			await super.close();
		} catch (error) {
			this.closeFailed = true;
			throw error;
		}
	}
}

/** 每个写者独占一个连接。外层串行调用，含初始化失败时的回滚。 */
export class WriterStorage {
	private readonly handle: DatabaseSync;
	private readonly database: WriterDatabase;
	private storage?: SqliteStorage;
	private writerStopped = false;

	constructor(path: string) {
		this.handle = new DatabaseSync(toNamespacedPath(path), { timeout: 5000 });
		this.database = new WriterDatabase(this.handle);
	}

	async open() {
		// 与 Pi 1.10.0 的 openNodeSqliteDatabase 保持一致；由租约预先建立并核实目录。
		await this.database.exec("PRAGMA journal_mode = WAL");
		await this.database.exec("PRAGMA synchronous = NORMAL");
		await this.database.exec("PRAGMA wal_autocheckpoint = 1000");
		this.storage = await SqliteStorage.open(this.database);
		return this.storage;
	}

	get sqlite() {
		if (!this.storage) throw new Error("Durable storage not initialized");
		return this.storage;
	}

	async close(writer?: Pick<Session, "close" | "closed">) {
		if (writer && !this.writerStopped) {
			try {
				await writer.close(ctx);
				await writer.closed;
			} catch (error) {
				// 提前拒绝不代表已经停止；没有终态时下次仍由原写者关闭。
				void writer.closed.then(() => {
					this.writerStopped = true;
				});
				throw error;
			}
		} else if (this.database.closeFailed) {
			// 适配器可能已置 closed；原句柄若仍打开，不能依赖第二次适配器调用确认。
			if (this.handle.isOpen) this.handle.close();
		} else if (this.storage) {
			await this.storage.close(ctx);
		} else {
			await this.database.close();
		}
		if (this.handle.isOpen) throw new Error("Durable SQLite close unconfirmed");
	}
}
