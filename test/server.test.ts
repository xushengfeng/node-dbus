import { type ChildProcess, spawn } from "child_process";
import fs from "fs";
import path from "path";
const mus = require("myde-unix-socket") as typeof import("myde-unix-socket");
import type { USocket } from "myde-unix-socket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbusClient } from "../src/client";
import { dbusServer, serverReturn } from "../src/server";
import { dbusIO } from "../src/dbus";
import { dbusVariant } from "../src";

const SOCKET_PATH = path.join(__dirname, "test-server-bus.sock");
const FD_FILE = path.join(__dirname, "test-server-fd.txt");
const FD_CONTENT = "hello from fd";

describe("D-Bus Server and Client Integration", () => {
	let clientSocket: USocket;
	let serverSocket: USocket;
	let clientIO: dbusIO;
	let serverIO: dbusIO;
	let daemon: ChildProcess;
	let server: dbusServer;
	const openedFds: number[] = [];

	beforeAll(async () => {
		if (fs.existsSync(SOCKET_PATH)) {
			fs.unlinkSync(SOCKET_PATH);
		}
		fs.writeFileSync(FD_FILE, FD_CONTENT);

		daemon = spawn("dbus-daemon", [
			"--session",
			`--address=unix:path=${SOCKET_PATH}`,
			"--print-address",
		]);

		await new Promise<void>((resolve, reject) => {
			daemon.stdout?.on("data", () => resolve());
			daemon.on("error", reject);
			setTimeout(() => reject(new Error("Daemon start timeout")), 5000);
		});

		// Connect Server
		serverSocket = new mus.USocket();
		await new Promise<void>((resolve, reject) => {
			serverSocket.connect(SOCKET_PATH, () => resolve());
			serverSocket.on("error", reject);
		});
		serverIO = new dbusIO({ socket: serverSocket });
		await serverIO.connect();

		// Connect Client
		clientSocket = new mus.USocket();
		await new Promise<void>((resolve, reject) => {
			clientSocket.connect(SOCKET_PATH, () => resolve());
			clientSocket.on("error", reject);
		});
		clientIO = new dbusIO({ socket: clientSocket });
		await clientIO.connect();

		// Initialize Server
		server = new dbusServer(serverIO, "com.example.TestServer");
		await server.init();
	});

	afterAll(() => {
		clientSocket?.destroy();
		serverSocket?.destroy();
		daemon?.kill();
		for (const fd of openedFds) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
		try {
			if (fs.existsSync(SOCKET_PATH)) {
				fs.unlinkSync(SOCKET_PATH);
			}
		} catch (e) {}
		try {
			if (fs.existsSync(FD_FILE)) {
				fs.unlinkSync(FD_FILE);
			}
		} catch (e) {}
	});

	it("should serve methods and respond to client calls", async () => {
		// Expose a method on the server
		server.addObject("/com/example/TestObject", "com.example.TestInterface", {
			Echo: (text: string) => {
				return serverReturn("s", text);
			},
			Add: (a: number, b: number) => {
				return serverReturn("i", a + b);
			},
			ReturnDict: () => {
				return serverReturn<"a{sv}">("a{sv}", [
					["key1", dbusVariant<"s">("s", "value1")],
				]);
			},
			ReturnArrayOfDict: () => {
				return serverReturn<"aa{sv}">("aa{sv}", [
					[
						["key1", dbusVariant<"s">("s", "value1")],
						["key2", dbusVariant<"i">("i", 100)],
					],
					[["keyA", dbusVariant<"s">("s", "valueA")]],
				]);
			},
		});

		const client = new dbusClient({ io: clientIO });
		const service = await client.getService("com.example.TestServer");
		const obj = await service.getObject("/com/example/TestObject");
		const iface = await obj.getInterface("com.example.TestInterface");

		// Test ReturnDict
		const [dictRes] = await iface.call("ReturnDict").as<"a{sv}">();
		expect(dictRes).toEqual([
			[
				"key1",
				{
					signature: "s",
					value: ["value1"],
				},
			],
		]);

		// Test ReturnArrayOfDict (aa{sv})
		const [arrayOfDictRes] = await iface
			.call("ReturnArrayOfDict")
			.as<"aa{sv}">();
		expect(arrayOfDictRes).toEqual([
			[
				["key1", { signature: "s", value: ["value1"] }],
				["key2", { signature: "i", value: [100] }],
			],
			[["keyA", { signature: "s", value: ["valueA"] }]],
		]);

		// Test Echo
		const [echoRes] = await iface.call("Echo", "s", "hello world").as<"s">();
		expect(echoRes).toBe("hello world");

		console.log("ccc");

		// Test Add
		const [addRes] = await iface.call("Add", "ii", 5, 7).as<"i">();
		expect(addRes).toBe(12);

		console.log("aaa");

		// Test Unknown Method
		try {
			await iface.call("UnknownMethod", "").await();
			expect(true).toBe(false); // should not reach here
		} catch (e: any) {
			expect(e.message).toContain("UnknownMethod");
		}
	});

	it("should serve methods without owning a bus name", async () => {
		const noNameSocket = new mus.USocket();
		await new Promise<void>((resolve, reject) => {
			noNameSocket.connect(SOCKET_PATH, () => resolve());
			noNameSocket.on("error", reject);
		});
		const noNameIO = new dbusIO({ socket: noNameSocket });
		await noNameIO.connect();
		const noNameServer = new dbusServer(noNameIO);
		await noNameServer.init();
		noNameServer.addObject("/com/example/NoName", "com.example.NoName", {
			Echo: (text: string) => serverReturn("s", text),
		});

		const uniqueName = noNameIO.getUniqueName();
		expect(uniqueName).toBeTruthy();

		const client = new dbusClient({ io: clientIO });
		const service = await client.getService(uniqueName!);
		const obj = await service.getObject("/com/example/NoName");
		const iface = await obj.getInterface("com.example.NoName");
		const [echo] = await iface.call("Echo", "s", "no-name").as<"s">();
		expect(echo).toBe("no-name");

		noNameSocket.destroy();
	});

	it("should pass unix fds in both directions", async () => {
		server.addObject("/com/example/FdObject", "com.example.FdInterface", {
			ReadFd: (fd: number) => {
				const buffer = Buffer.alloc(64);
				const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
				fs.closeSync(fd);
				return serverReturn("s", buffer.subarray(0, length).toString());
			},
			OpenFd: () => {
				const fd = fs.openSync(FD_FILE, "r");
				openedFds.push(fd);
				return serverReturn("h", fd);
			},
		});

		const client = new dbusClient({ io: clientIO });
		const service = await client.getService("com.example.TestServer");
		const obj = await service.getObject("/com/example/FdObject");
		const iface = await obj.getInterface("com.example.FdInterface");

		const clientFd = fs.openSync(FD_FILE, "r");
		try {
			const [content] = await iface.call("ReadFd", "h", clientFd).as<"s">();
			expect(content).toBe(FD_CONTENT);
		} finally {
			fs.closeSync(clientFd);
		}

		const [receivedFd] = await iface.call("OpenFd").as<"h">();
		try {
			const buffer = Buffer.alloc(64);
			const length = fs.readSync(receivedFd, buffer, 0, buffer.length, 0);
			expect(buffer.subarray(0, length).toString()).toBe(FD_CONTENT);
		} finally {
			fs.closeSync(receivedFd);
		}
	});

	it("should emit and receive signals", async () => {
		const client = new dbusClient({ io: clientIO });
		const service = await client.getService("com.example.TestServer");
		const obj = await service.getObject("/com/example/TestObject");
		const iface = await obj.getInterface("com.example.TestInterface");

		const signalPromise = new Promise<string>((resolve) => {
			iface.on<"s">("TestSignal", (text) => {
				resolve(text);
			});
		});

		// Emit from server
		setTimeout(() => {
			server.emitSignal(
				"/com/example/TestObject",
				"com.example.TestInterface",
				"TestSignal",
				"s",
				["signal_data"],
			);
		}, 100);

		const data = await signalPromise;
		expect(data).toBe("signal_data");
	});
});
