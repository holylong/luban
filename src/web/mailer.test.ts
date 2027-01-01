import { Duplex } from "node:stream";
import { connect } from "node:tls";
import { describe, expect, it, vi } from "vitest";
import { sendRelayAlert, sendVerificationEmail, smtpFromEnv } from "./mailer.js";

vi.mock("node:tls", () => ({ connect: vi.fn() }));

const config = { host: "smtp.example.test", port: 465, from: "sender@example.test", password: "test-only" };

it("sends the operator alert separately from verification codes over authenticated TLS", async () => {
  const messages: string[] = [];
  vi.mocked(connect).mockImplementation(() => {
    const replies = [250, 334, 334, 235, 250, 250, 354, 250];
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const line = chunk.toString();
        if (line.startsWith("From:")) messages.push(line);
        if (line.startsWith("RCPT TO")) messages.push(line.trim());
        if (replies.length) this.push(`${replies.shift()} OK\r\n`);
        done();
      },
    });
    queueMicrotask(() => { socket.emit("secureConnect"); socket.push("220 OK\r\n"); });
    return socket as ReturnType<typeof connect>;
  });
  await sendRelayAlert(config, "ops@example.test");
  await sendVerificationEmail(config, "user@example.test", "187231");
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ servername: config.host, rejectUnauthorized: true }));
  expect(messages[0]).toBe("RCPT TO:<ops@example.test>");
  expect(messages[2]).toBe("RCPT TO:<user@example.test>");
  const body = (i: number) => Buffer.from(messages[i]!.split("\r\n\r\n")[1]!.split("\r\n")[0]!, "base64").toString();
  expect(body(1)).toContain("中继已停用");
  expect(body(1)).not.toMatch(/验证码|test-only|user@example|187231/u);
  expect(body(3)).toContain("187231");
});

it("rejects multiple recipients and control characters before opening a socket", async () => {
  vi.mocked(connect).mockClear();
  for (const address of ["ops@example.test\r\nBcc: x@y.test", "a@example.test,b@example.test", "a>@example.test"]) {
    await expect(sendRelayAlert(config, address)).rejects.toThrow(/地址无效/u);
  }
  expect(connect).not.toHaveBeenCalled();
});

describe("SMTP configuration", () => {
  it("is disabled unless both mailbox and app password are present", () => {
    expect(smtpFromEnv({})).toBeUndefined();
    expect(smtpFromEnv({ LUBAN_RELAY_SMTP_EMAIL: "sender@example.com" })).toBeUndefined();
    expect(smtpFromEnv({ LUBAN_RELAY_SMTP_PASSWORD: "secret" })).toBeUndefined();
  });

  it("defaults to 163 SMTPS and honours overrides", () => {
    expect(smtpFromEnv({
      LUBAN_RELAY_SMTP_EMAIL: " sender@example.com ",
      LUBAN_RELAY_SMTP_PASSWORD: " app-password ",
    })).toEqual({
      host: "smtp.163.com",
      port: 465,
      from: "sender@example.com",
      password: "app-password",
    });
    expect(smtpFromEnv({
      LUBAN_RELAY_SMTP_EMAIL: "sender@example.com",
      LUBAN_RELAY_SMTP_PASSWORD: "app-password",
      LUBAN_RELAY_SMTP_HOST: "smtp.example.com",
      LUBAN_RELAY_SMTP_PORT: "2465",
    })).toMatchObject({ host: "smtp.example.com", port: 2465 });
  });
});
