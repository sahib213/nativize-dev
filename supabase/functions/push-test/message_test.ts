import { parseTestMessage, sendTestPush } from "./message.ts";

Deno.test("push test sends one device target to Google's fixed endpoint, with no topic", async () => {
  const input = parseTestMessage({ project: "fixture-app", deviceToken: "test-device-registration-token", googleToken: "fixture-google-access-token", topic: "everyone" });
  const reply = await sendTestPush(input, (url, options) => {
    if (url !== "https://fcm.googleapis.com/v1/projects/fixture-app/messages:send") throw new Error("Wrong URL");
    const { message } = JSON.parse(String(options?.body));
    if (message.token !== "test-device-registration-token" || message.topic || message.condition) throw new Error("Unexpected audience");
    if ((options?.headers as Record<string, string>).Authorization !== "Bearer fixture-google-access-token") throw new Error("Wrong token");
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
  if (!reply.accepted) throw new Error("Expected accepted response");
});

Deno.test("push rejects malformed project paths and does not return provider response bodies", async () => {
  const fields = { deviceToken: "test-device-registration-token", googleToken: "fixture-google-access-token" };
  let rejected = false;
  try { parseTestMessage({ ...fields, project: "../other-project" }); } catch { rejected = true; }
  if (!rejected) throw new Error("Invalid project path accepted");
  const reply = await sendTestPush(parseTestMessage({ ...fields, project: "fixture-app" }), () => Promise.resolve(new Response(fields.googleToken, { status: 403 })));
  if (reply.accepted || reply.message.includes(fields.googleToken)) throw new Error("Unexpected credential returned");
});
