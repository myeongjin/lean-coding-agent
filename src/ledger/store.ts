// 원장 이벤트 저장. 덧붙이기만 하고, 쓰기는 잠금 파일로 한 번에 하나씩 처리한다.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { emptyState, reduce, stamp } from "./ledger.ts";
import type { EventBody, LedgerEvent, State } from "./types.ts";

export class Store {
	readonly dir: string;
	readonly file: string;
	private lockFile: string;

	constructor(root: string) {
		this.dir = join(root, ".lean-agent", "ledger");
		this.file = join(this.dir, "events.jsonl");
		this.lockFile = join(this.dir, ".lock");
	}

	events(): LedgerEvent[] {
		if (!existsSync(this.file)) return [];
		return readFileSync(this.file, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as LedgerEvent);
	}

	load(): State {
		return this.events().reduce<State>((s, e) => reduce(s, e), emptyState());
	}

	/** 잠금을 잡고 최신 상태를 읽어 fn에 넘긴다. fn이 돌려준 이벤트를 덧붙인다. */
	async transact<T>(fn: (state: State) => Promise<{ events: EventBody[]; result: T }>): Promise<{ state: State; result: T }> {
		mkdirSync(this.dir, { recursive: true });
		await this.lock();
		try {
			let state = this.load();
			const { events, result } = await fn(state);
			if (events.length) {
				const stamped = stamp(events, state.seq);
				appendFileSync(this.file, stamped.map((e) => JSON.stringify(e)).join("\n") + "\n");
				for (const e of events) state = reduce(state, e);
			}
			return { state, result };
		} finally {
			rmSync(this.lockFile, { force: true });
		}
	}

	private async lock(): Promise<void> {
		mkdirSync(dirname(this.lockFile), { recursive: true });
		const deadline = Date.now() + 180_000;
		for (;;) {
			try {
				closeSync(openSync(this.lockFile, "wx"));
				return;
			} catch {
				// 죽은 프로세스가 남긴 잠금은 5분 뒤 무시한다
				try {
					if (Date.now() - statSync(this.lockFile).mtimeMs > 300_000) rmSync(this.lockFile, { force: true });
				} catch {}
				if (Date.now() > deadline) throw new Error("원장 잠금을 얻지 못했습니다 (.lean-agent/ledger/.lock)");
				await new Promise((r) => setTimeout(r, 50));
			}
		}
	}
}
