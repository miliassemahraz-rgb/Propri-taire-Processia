const BASE = process.env['MAILPIT_URL'] ?? 'http://localhost:58025';

export interface MailSummary {
  Subject: string;
  To: { Address: string }[];
}

export async function clearMailbox(): Promise<void> {
  await fetch(`${BASE}/api/v1/messages`, { method: 'DELETE' });
}

/** Courriels captés par Mailpit (le worker envoie toutes les 5 secondes). */
export async function messages(): Promise<MailSummary[]> {
  const response = await fetch(`${BASE}/api/v1/messages`);
  const body = (await response.json()) as { messages?: MailSummary[] };
  return body.messages ?? [];
}

export async function messagesFor(address: string): Promise<MailSummary[]> {
  return (await messages()).filter((message) =>
    message.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()),
  );
}
