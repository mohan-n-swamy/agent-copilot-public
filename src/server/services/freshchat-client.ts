// =============================================================
// Freshchat API Client
// Fetches full conversation messages by conversation ID
// =============================================================

const FRESHCHAT_API_BASE = process.env.FRESHCHAT_API_BASE_URL || 'https://api.in.freshchat.com/v2';
const FRESHCHAT_API_KEY = process.env.FRESHCHAT_API_KEY || '';

interface FreshchatMessage {
  message_type: string;
  actor_type: string; // 'user' | 'agent' | 'system'
  actor_id: string;
  created_time: string;
  message_parts: Array<{
    text?: { content: string };
    image?: { url: string };
    file?: { url: string; name: string };
  }>;
}

interface FreshchatConversation {
  conversation_id: string;
  status: string;
  messages: FreshchatMessage[];
}

export interface ParsedMessage {
  isAgent: boolean;
  text: string;
  timestamp: string;
  actorType: string;
  imageUrl?: string;
  fileUrl?: string;
}

async function freshchatFetch(path: string, signal?: AbortSignal) {
  if (!FRESHCHAT_API_KEY) throw new Error('FRESHCHAT_API_KEY not configured');

  const resp = await fetch(`${FRESHCHAT_API_BASE}${path}`, {
    headers: {
      'Authorization': `Bearer ${FRESHCHAT_API_KEY}`,
      'Content-Type': 'application/json',
    },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Freshchat API ${resp.status}: ${text}`);
  }

  return resp.json();
}

export async function getConversationMessages(conversationId: string): Promise<ParsedMessage[]> {
  const allMessages: ParsedMessage[] = [];
  const appendPage = (data: any): number => {
    const messages: FreshchatMessage[] = data.messages || [];
    for (const msg of messages) {
      const parts = msg.message_parts || [];
      const textParts = parts.filter(p => p.text?.content).map(p => {
        // Strip HTML tags (Freshchat sends <b>, <br>, <i>, etc.)
        return p.text!.content
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'");
      });
      const imagePart = parts.find(p => p.image?.url);
      const filePart = parts.find(p => p.file?.url);

      // Include messages with text, images, files, or system events
      if (textParts.length > 0 || imagePart || filePart || msg.actor_type === 'system') {
        const parsed: ParsedMessage = {
          isAgent: msg.actor_type === 'agent',
          text: textParts.join('\n') || (msg as any).message_type || '',
          timestamp: msg.created_time,
          actorType: msg.actor_type,
        };
        if (imagePart) {
          parsed.imageUrl = imagePart.image!.url;
          console.log('[freshchat] Image URL found:', parsed.imageUrl?.substring(0, 120));
        }
        if (filePart) {
          parsed.fileUrl = filePart.file!.url;
          console.log('[freshchat] File URL found:', parsed.fileUrl?.substring(0, 120));
        }
        allMessages.push(parsed);
      }
    }
    return messages.length;
  };

  const pathFor = (page: number) =>
    `/conversations/${conversationId}/messages?page=${page}&items_per_page=50`;

  // Most conversations fit on page 1. Never let irrelevant speculative pages
  // consume its 15-second timeout. For long chats, start the next two pages in
  // parallel; await them in order and abort the later page as soon as an
  // earlier short page proves EOF. Required-page failures still fail closed.
  const firstCount = appendPage(await freshchatFetch(pathFor(1)));
  if (firstCount === 50) {
    let page = 2;
    let hasMore = true;
    while (hasMore) {
      const laterController = new AbortController();
      const currentPromise = freshchatFetch(pathFor(page));
      const laterPromise = freshchatFetch(pathFor(page + 1), laterController.signal);
      // Always observe the speculative promise, including an intentional abort.
      laterPromise.catch(() => undefined);

      const currentCount = appendPage(await currentPromise);
      if (currentCount < 50) {
        laterController.abort();
        break;
      }

      const laterCount = appendPage(await laterPromise);
      if (laterCount < 50) hasMore = false;
      page += 2;
    }
  }

  // Freshchat returns newest first — reverse for chronological order
  return allMessages.reverse();
}

export async function getConversation(conversationId: string) {
  return freshchatFetch(`/conversations/${conversationId}`);
}

/**
 * Fetch just the conversation-level status (new/assigned/resolved/reopened).
 * Freshchat tracks resolve/reopen here, NOT as a guaranteed system message
 * (per developers.freshchat.com/api). Fail-soft — returns null on any error so
 * extraction never blocks on it.
 */
export async function getConversationStatus(conversationId: string): Promise<string | null> {
  try {
    const data = (await freshchatFetch(`/conversations/${conversationId}`)) as FreshchatConversation;
    return data?.status ?? null;
  } catch (err) {
    console.warn(`[freshchat] getConversationStatus failed for ${conversationId}:`, (err as Error).message);
    return null;
  }
}
