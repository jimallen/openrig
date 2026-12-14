import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { UseMutateFunction } from "@tanstack/react-query";

export interface ChatMessage {
  id: string;
  rigId: string;
  sender: string;
  kind: string;
  body: string;
  topic: string | null;
  createdAt: string;
}

async function fetchChatHistory(rigId: string): Promise<ChatMessage[]> {
  const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/chat/history?limit=50`);
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as ChatMessage[];
}

async function sendChatMessage(rigId: string, body: string, sender: string): Promise<ChatMessage> {
  const res = await fetch(`/api/rigs/${encodeURIComponent(rigId)}/chat/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sender, body }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  return (await res.json()) as ChatMessage;
}

/** One chat message to post to a rig, under the sender's name. */
export interface SendChatMessageRequest {
  body: string;
  sender: string;
}

/** A rig's chat: its recent history, live-refreshed, and a way to post to it. */
export interface RigChat {
  messages: ChatMessage[];
  isLoading: boolean;
  error: Error | null;
  send: UseMutateFunction<ChatMessage, Error, SendChatMessageRequest, unknown>;
  isSending: boolean;
}

export function useRigChat(rigId: string): RigChat {
  const queryClient = useQueryClient();

  const historyQuery = useQuery({
    queryKey: ["rig", rigId, "chat"],
    queryFn: () => fetchChatHistory(rigId),
    enabled: !!rigId,
  });

  const sendMutation = useMutation({
    mutationFn: ({ body, sender }: SendChatMessageRequest) =>
      sendChatMessage(rigId, body, sender),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "chat"] });
    },
  });

  // SSE live updates — listen for chat.message events
  useEffect(() => {
    if (!rigId) return;

    const es = new EventSource(`/api/rigs/${encodeURIComponent(rigId)}/chat/watch`);

    es.addEventListener("message", () => {
      // Invalidate to refetch on new messages
      void queryClient.invalidateQueries({ queryKey: ["rig", rigId, "chat"] });
    });

    return () => {
      es.close();
    };
  }, [rigId, queryClient]);

  return {
    messages: historyQuery.data ?? [],
    isLoading: historyQuery.isPending,
    error: historyQuery.error,
    send: sendMutation.mutate,
    isSending: sendMutation.isPending,
  };
}
