export function parseTestMessage(value: Record<string, unknown>) {
  const project = String(value.project || "").trim();
  const token = String(value.deviceToken || "").trim();
  const googleToken = String(value.googleToken || "").trim();
  const title = String(value.title || "Nativize test").trim();
  const body = String(value.body || "Your app can receive push notifications.").trim();
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) || !/^[A-Za-z0-9_:\-.]{20,4096}$/.test(token) || !/^[A-Za-z0-9_\-.]{20,4096}$/.test(googleToken)) throw new Error("Enter a Firebase project ID, a device token, and a short-lived Google access token.");
  if (!title || title.length > 80 || !body || body.length > 250) throw new Error("Use a title up to 80 characters and a message up to 250.");
  return { project, googleToken, message: { token, notification: { title, body } } };
}

export async function sendTestPush(input: ReturnType<typeof parseTestMessage>, send: typeof fetch = fetch) {
  const response = await send("https://fcm.googleapis.com/v1/projects/" + input.project + "/messages:send", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
    headers: { Authorization: "Bearer " + input.googleToken, "Content-Type": "application/json" },
    body: JSON.stringify({ message: input.message }),
  });
  if (response.ok) return { accepted: true as const };
  const status = response.status;
  const message = status === 401 || status === 403 ? "Firebase did not authorize this token or project. Refresh your Google access token and check messaging permissions and APNs credentials." :
    status === 400 || status === 404 ? "Firebase did not accept this device token. Copy a fresh token from the app and verify it belongs to this Firebase project." :
    "Firebase could not take the test message. Try again later.";
  return { accepted: false as const, message };
}
