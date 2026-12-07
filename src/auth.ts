import type { USocket } from "myde-unix-socket";
import type net from "net";

/** 可用于 D-Bus 连接的 socket 类型 */
export type SocketLike = USocket | net.Socket;

/** 获取当前进程的 UID */
function getUid(): string {
	return process.getuid?.()?.toString() ?? "1000";
}

/** 将 UID 字符串编码为十六进制 */
function encodeUid(uid: string): string {
	return Array.from(uid)
		.map((c) => c.charCodeAt(0).toString(16).padStart(2, "0"))
		.join("");
}

/** socket 是否支持通过 SCM_RIGHTS 传递文件描述符 */
function supportsUnixFds(socket: SocketLike): boolean {
	return (socket as any)?._writableState?.objectMode === true;
}

/**
 * 使用 EXTERNAL 机制对 D-Bus socket 进行认证
 *
 * socket 支持文件描述符传递时，会先通过 `NEGOTIATE_UNIX_FD` 协商，
 * 只有协商成功后 daemon 才允许收发带 `UNIX_FDS` 的消息。
 * @param socket - 要认证的 socket 连接
 */
export async function authenticate(socket: SocketLike): Promise<void> {
	const uid = getUid();
	const encodedUid = encodeUid(uid);
	const negotiateFds = supportsUnixFds(socket);

	return new Promise((resolve, reject) => {
		let buffer = "";
		let authenticated = false;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			(socket as any).off("data", onData);
			if (timer) clearTimeout(timer);
		};

		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const begin = () => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.write(Buffer.from("BEGIN\r\n"));
			resolve();
		};

		const onData = (data: Buffer) => {
			buffer += data.toString("latin1");
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);

				if (!authenticated) {
					if (line.startsWith("OK")) {
						authenticated = true;
						if (negotiateFds) {
							socket.write(Buffer.from("NEGOTIATE_UNIX_FD\r\n"));
						} else {
							begin();
							return;
						}
					} else if (line.startsWith("ERROR")) {
						fail(new Error(`Auth error: ${line}`));
						return;
					}
				} else if (line.startsWith("AGREE_UNIX_FD")) {
					begin();
					return;
				} else if (line.startsWith("ERROR")) {
					// daemon 不支持文件描述符传递，继续普通连接
					begin();
					return;
				}

				newline = buffer.indexOf("\n");
			}
		};

		(socket as any).on("data", onData);
		socket.write(Buffer.from([0])); // null byte
		socket.write(Buffer.from(`AUTH EXTERNAL ${encodedUid}\r\n`));

		timer = setTimeout(() => fail(new Error("Auth timeout")), 5000);
	});
}
