// Token counts the gateway estimates before a call. The provider's reported usage is what's charged.

export interface Message {
  role: "user" | "assistant";
  content: string;
}

/** About four characters a token, plus a few per message for formatting: a deliberate overestimate. */
export function estimateInputTokens(messages: Message[]): number {
  return messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 4) + 4, 0);
}
