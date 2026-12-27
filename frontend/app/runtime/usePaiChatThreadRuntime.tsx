"use client";

import {
  ChatModelAdapter,
  ChatModelRunOptions,
  ThreadMessage,
  ChatModelRunResult,
  AssistantRuntimeProvider,
  useThreadListItem,
  ThreadHistoryAdapter,
  ExportedMessageRepository,
  RuntimeAdapterProvider,
} from '@assistant-ui/react';
import { INTERNAL } from '@assistant-ui/react';

import { EdgeRuntimeOptions } from '@assistant-ui/react-edge';
const { splitLocalRuntimeOptions } = INTERNAL;
import { jsonrepair } from 'jsonrepair';
import {
  useLocalThreadRuntime,
  unstable_useRemoteThreadListRuntime as useRemoteThreadListRuntime,
  type unstable_RemoteThreadListAdapter,
} from '@assistant-ui/react';
import { ReactNode, useMemo, createContext, useContext, useState, useCallback } from 'react';
import { useChatOptions } from '../providers/chat';
import { UploadAttachmentAdapter } from '../attachments/upload_attachment_adapter';
import { v4 as uuidv4 } from 'uuid';
import { AssistantStream, PlainTextDecoder } from "assistant-stream";
import { useTenantFetch } from '@/hooks/use-tenant-fetch';
import { fetchDemoChatResponse, buildDemoChatResponse } from '@/lib/demo-chat';
import { isDemoSessionActive } from '@/lib/demo-auth';
import { useDemoSession } from '@/app/providers/demo-session';

// Token usage context for tracking message token counts
export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface MessageTokenUsage {
  messageId: string;
  usage: TokenUsage;
}

interface TokenUsageContextType {
  usageMap: Map<string, TokenUsage>;
  setUsage: (messageId: string, usage: TokenUsage) => void;
  getUsage: (messageId: string) => TokenUsage | undefined;
  version: number; // Used to trigger re-renders when usage changes
}

const TokenUsageContext = createContext<TokenUsageContextType | null>(null);

export const useTokenUsage = () => {
  const context = useContext(TokenUsageContext);
  if (!context) {
    return { usageMap: new Map(), setUsage: () => {}, getUsage: () => undefined, version: 0 };
  }
  return context;
};

export const TokenUsageProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [usageMap] = useState(() => new Map<string, TokenUsage>());
  const [version, setVersion] = useState(0);

  const setUsage = useCallback((messageId: string, usage: TokenUsage) => {
    usageMap.set(messageId, usage);
    setVersion(v => v + 1); // Trigger re-render for all consumers
  }, [usageMap]);

  const getUsage = useCallback((messageId: string) => {
    return usageMap.get(messageId);
  }, [usageMap]);

  // Include version in context value to ensure consumers re-render when usage changes
  const contextValue = useMemo(() => ({
    usageMap,
    setUsage,
    getUsage,
    version,
  }), [usageMap, setUsage, getUsage, version]);

  return (
    <TokenUsageContext.Provider value={contextValue}>
      {children}
    </TokenUsageContext.Provider>
  );
};

interface Props {
  children?: ReactNode;
}

type HeadersValue = Record<string, string> | Headers;
let isInitializing = false;
let initializedThreadId = "";
let msgParentIdMap = new Map<string, string>();


function toByteStream(data: string | Buffer): ReadableStream<Uint8Array> {
  let uint8: Uint8Array;

  if (typeof data === 'string') {
    uint8 = new TextEncoder().encode(data);
  } else {
    uint8 = data; // Buffer is Uint8Array
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(uint8);
      controller.close();
    }
  });
}

function delay(ms: any) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
export type EdgeModelAdapterOptions = {
  api: string;
  /**
   * Callback function to be called when the API response is received.
   */
  onResponse?: (response: Response) => void | Promise<void>;
  /**
   * Optional callback function that is called when the assistant message is finished streaming.
   */
  onFinish?: (message: ThreadMessage) => void;
  /**
   * Callback function to be called when an error is encountered.
   */
  onError?: (error: Error) => void;
  /**
   * Callback function to be called when token usage is received.
   */
  onUsage?: (messageId: string, usage: TokenUsage) => void;

  credentials?: RequestCredentials;

  /**
   * Headers to be sent with the request.
   * Can be a static headers object or a function that returns a Promise of headers.
   */
  headers?: HeadersValue | (() => Promise<HeadersValue>);

  body?: object;

  /**
   * Tenant-aware fetch function for API calls
   */
  tenantFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

// This adapter connects LocalRuntime to your AI backend
function AddOrMergeToolCall(
  eventQueue: Array<{ type: string; data: any }>,
  toolCall: any,
): void {
  const existingIndex = eventQueue.findIndex(
    (item) => item.type === 'tool-call' && item.data.id === toolCall.id,
  );

  if (existingIndex !== -1) {
    
    const existing = eventQueue[existingIndex];
    existing.data = toolCall; 
  } else {
    
    eventQueue.push({
      type: 'tool-call',
      data: toolCall,
    });
  }
}

export class MyModelAdapter implements ChatModelAdapter {
  constructor(private options: EdgeModelAdapterOptions) {}
  async *run({
    messages,
    runConfig,
    abortSignal,
    context,
    unstable_getMessage,
  }: ChatModelRunOptions) {
    const headersValue =
      typeof this.options.headers === 'function'
        ? await this.options.headers()
        : this.options.headers;

    const headers = new Headers(headersValue);
    headers.set('Content-Type', 'application/json');
    const enableAttachments = messages.some(
      (m) => (m.attachments ?? []).length > 0,
    );

    const fetchFn = this.options.tenantFetch ?? fetch;
    // Frontend demo mode: try the server-side demo route first (real
    // provider-backed answer when LLM_API_KEY is configured), and only fall
    // back to the local clearly-labelled simulated SSE stream when no
    // provider is available. Real deployments with a live backend and a real
    // NextAuth session are unaffected (demo path returns null for them).
    const payload = JSON.stringify({
      system: context.system,
      messages: messages,
      tools: [],
      runConfig,
      ...context.callSettings,
      ...context.config,
      ...this.options.body,
      stream: true,
    });
    const demoResponse = await fetchDemoChatResponse(payload, headers, abortSignal);
    const result =
      demoResponse ??
      buildDemoChatResponse(abortSignal, payload) ??
      (await fetchFn(this.options.api, {
        method: 'POST',
        headers,
        credentials: this.options.credentials ?? 'same-origin',
        body: payload,
        signal: abortSignal,
      }));

    await this.options.onResponse?.(result);
    if (!result.ok) {
      throw new Error(`Status ${result.status}: ${await result.text()}`);
    }
    if (!result.body) {
      throw new Error('Response body is null');
    }

    const reader = result.body.getReader();
    const decoder = new TextDecoder();
    let content = "";
    let reasoning_content = "";
    // let toolCalls: { [key: string]: any } = {};
    let buffer = '';
    let lastUsage: TokenUsage | null = null;  // Track token usage from chunks

    const currentToolCallMap: {
      [key: string]: {
        id: string;
        type: string;
        function: { name: string; arguments: string };
        state?: string;
        result?: string;
        isError: boolean;
      };
    } = {};

    const eventQueue: Array<{
      type: "text" | "tool-call" | "reasoning";
      data: any;
    }> = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!; 
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          // SSE terminator / keep-alives — nothing to parse
          if (!payload || payload === '[DONE]') continue;
          let chunk: any;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }

          const delta = chunk.choices?.[0]?.delta;
          // OpenAI-compatible providers send `role` only on the first delta of a
          // message, so a missing role means "same speaker as before".
          const isAssistantDelta = !delta?.role || delta.role === 'assistant';

          // Capture token usage from chunk (usually in the last chunk)
          if (chunk.usage) {
            lastUsage = {
              prompt_tokens: chunk.usage.prompt_tokens || 0,
              completion_tokens: chunk.usage.completion_tokens || 0,
              total_tokens: chunk.usage.total_tokens || 0,
            };
          }

          if (delta?.reasoning_completed) {
            
            reasoning_content = "";
          }

          if (isAssistantDelta && delta?.reasoning_content) {
            reasoning_content += delta.reasoning_content;
            if (eventQueue.length === 0 || eventQueue[eventQueue.length - 1].type !== "reasoning") {
              eventQueue.push({
                type: "reasoning",
                data: reasoning_content,
              })
            } else {
              
              eventQueue[eventQueue.length - 1].data = reasoning_content;
            }
          }

          if (isAssistantDelta && delta?.content) {
            if (chunk.safety_violation) {
              content = delta.content
            }
            else {
              content += delta.content;
            }

            if (eventQueue.length === 0 || eventQueue[eventQueue.length - 1].type !== 'text'
            ) {
              eventQueue.push({
                type: 'text',
                data: content,
              });
            } else {
              
              eventQueue[eventQueue.length - 1].data = content;
            }
          }
          if (chunk?.actions) {
            reasoning_content = ""; 
            for (const toolCall of chunk.actions) {
              const toolCallId = toolCall.id;
              const toolCallName = toolCall.function?.name?.replace(/search-knowledgebase.*/, "search-knowledgebase");
              if (!currentToolCallMap[toolCallId]) {
                currentToolCallMap[toolCallId] = {
                  id: toolCallId,
                  type: 'function',
                  function: {
                    name: toolCallName || '',
                    arguments: JSON.parse(
                      jsonrepair(toolCall.function?.arguments || '{}'),
                    ),
                  },
                  state: 'running',
                  result: undefined,
                  isError: false,
                };
              }
              
              if (toolCallName) {
                currentToolCallMap[toolCallId].function.name =
                  toolCallName;
              }
              if (toolCall.function?.arguments) {
                
                try {
                  const argumentsStr = toolCall.function.arguments;
                  if (argumentsStr && typeof argumentsStr === 'string') {
                    try {
                      
                      const jsonr = jsonrepair(argumentsStr);
                      currentToolCallMap[toolCallId].function.arguments =
                        JSON.parse(jsonr || '{}');
                    } catch (jsonrepairError) {
                      console.warn('jsonrepair failed, trying direct JSON parse:', jsonrepairError);
                      
                      try {
                        currentToolCallMap[toolCallId].function.arguments = JSON.parse(argumentsStr);
                      } catch (parseError) {
                        console.warn('Direct JSON parse also failed, using empty object string:', parseError);
                        currentToolCallMap[toolCallId].function.arguments = '{}';
                      }
                    }
                  } else {
                    
                    currentToolCallMap[toolCallId].function.arguments = 
                      typeof argumentsStr === 'object' ? JSON.stringify(argumentsStr) : String(argumentsStr || '{}');
                  }
                } catch (e) {
                  console.error('Unexpected error processing arguments:', e);
                  
                  currentToolCallMap[toolCallId].function.arguments = '{}';
                }
              }
              AddOrMergeToolCall(eventQueue, currentToolCallMap[toolCallId]);
            }
          }
          if (chunk?.observation) {
            
            
            const toolCallId = chunk?.observation?.tool?.id;
            if (toolCallId && currentToolCallMap[toolCallId]) {
              currentToolCallMap[toolCallId].state = 'complete';
              currentToolCallMap[toolCallId].result = chunk?.observation?.result || chunk?.observation?.error;
              currentToolCallMap[toolCallId].isError = chunk?.observation?.error != null && chunk?.observation?.error.trim() !== '';
              AddOrMergeToolCall(eventQueue, currentToolCallMap[toolCallId]);
            } else {
              console.warn(`Tool call with ID ${toolCallId} not found in observation.`, {
                toolCallId,
                availableIds: Object.keys(currentToolCallMap),
                observation: chunk?.observation
              });
            }
            content = ""; 
          }

          
          yield {
            content: eventQueue
              .map((event) => {
                if (event.type === "reasoning") {
                  return {
                    type: "reasoning" as const,
                    text: event.data,
                  };
                } else if (event.type === "text") {
                  return {
                    type: 'text' as const,
                    text: event.data,
                  };
                } else if (event.type === 'tool-call') {
                  const toolCall = event.data;
                  return {
                    type: 'tool-call' as const,
                    toolCallId: toolCall.id,
                    toolName: toolCall.function.name,
                    argsText: JSON.stringify(toolCall.function.arguments),
                    args: toolCall.function.arguments,
                    state: toolCall.state,
                    result: toolCall.result,
                    isError: toolCall.isError,
                  };
                }
                return null;
              })
              .filter(Boolean),
          } as ChatModelRunResult;
        }
      }
      
      
      const cancelledToolCallIds = new Set<string>();
      for (const toolCallId in currentToolCallMap) {
        const toolCall = currentToolCallMap[toolCallId];
        if (toolCall.state === 'running') {
          
          cancelledToolCallIds.add(toolCallId);
        }
      }
      
      
      const filteredEventQueue = eventQueue.filter((event) => {
        if (event.type === 'tool-call') {
          return !cancelledToolCallIds.has(event.data.id);
        }
        return true;
      });
      
      
      if (filteredEventQueue.length > 0) {
        yield {
          content: filteredEventQueue
            .map((event) => {
              if (event.type === "reasoning") {
                return {
                  type: "reasoning" as const,
                  text: event.data,
                };
              } else if (event.type === "text") {
                return {
                  type: 'text' as const,
                  text: event.data,
                };
              } else if (event.type === 'tool-call') {
                const toolCall = event.data;
                return {
                  type: 'tool-call' as const,
                  toolCallId: toolCall.id,
                  toolName: toolCall.function.name,
                  argsText: JSON.stringify(toolCall.function.arguments),
                  args: toolCall.function.arguments,
                  state: toolCall.state,
                  result: toolCall.result,
                  isError: toolCall.isError,
                };
              }
              return null;
            })
            .filter(Boolean),
        } as ChatModelRunResult;
      }
    }

    // Call onUsage callback with the captured token usage and message ID
    const finalMessage = unstable_getMessage();
    if (lastUsage && this.options.onUsage && finalMessage?.id) {
      this.options.onUsage(finalMessage.id, lastUsage);
    }

    this.options.onFinish?.(finalMessage);
  }
}

function createDatabaseAdapter(tenantFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): unstable_RemoteThreadListAdapter {
  // Frontend demo mode: no NextAuth principal, so /api/threads (session-gated
  // by requirePrincipal) would reject every call. Substitute a local synthetic
  // thread adapter — thread CRUD stays in-memory, the empty list is shown, and
  // only the model call goes to the server (/api/chat/demo). Real sessions are
  // unaffected.
  // The auth screens also have no backend session, so use the local adapter
  // there too instead of firing an unauthenticated /api/threads request.
  const localOnly =
    typeof window !== 'undefined' &&
    (isDemoSessionActive() || /^\/(login|signup)/.test(window.location.pathname));
  if (localOnly) {
    return {
      async list() {
        return { threads: [] };
      },
      async initialize() {
        const id = `demo-${uuidv4()}`;
        initializedThreadId = id;
        return { remoteId: id, externalId: id };
      },
      async rename() {},
      async archive() {},
      async unarchive() {},
      async delete() {},
      async generateTitle() {
        return AssistantStream.fromByteStream(
          toByteStream('Demo chat') as ReadableStream<Uint8Array<ArrayBuffer>>,
          new PlainTextDecoder(),
        );
      },
    };
  }
  return {
    async list() {
      try {
        const res = await tenantFetch(`/api/threads`);
        if (!res.ok) throw new Error('Get config failed.');
        const response = await res.json();
        return {
          threads: response.data.map((t: any) => ({
            status: t.archived ? 'archived' : 'regular',
            remoteId: t.id,
            title: t.title,
          })),
        };
      } catch (error) {
        // Backend unreachable — start with an empty thread list
        return { threads: [] };
      }
    },
    async initialize(threadId: string) {
      isInitializing = true;

      try {
        const url = `/api/threads`;
        const now = new Date();
        const formattedTime = `${now.getFullYear()}-${String(
          now.getMonth() + 1,
        ).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(
          now.getHours(),
        ).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

        const response = await tenantFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: 'NexaMind AI Assistant',
            title: `Chat - ${formattedTime}`, 
            archived: false,
          }),
        });

        if (!response.ok) {
          isInitializing = false;
          throw new Error(`Failed to create thread: ${response.statusText}`);
        }

        const result = await response.json();
        initializedThreadId = result.data.id;

        return {
          remoteId: result.data.id,
          externalId: result.data.id,
        };
      } catch (error) {
        console.error('Error creating thread:', error);
        throw error;
      }
      finally {
        isInitializing = false;
      }
    },
    async rename(remoteId, newTitle) {
      // await db.threads.update(remoteId, { title: newTitle });
      // const thread = mockThreads.find((t) => t.id === remoteId);
      // if (thread) thread.title = newTitle;
    },
    async archive(remoteId) {},
    async unarchive(remoteId) {},
    async delete(remoteId) {
      try {
        const res = await tenantFetch(`/api/threads/${remoteId}`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
          },
        });
        if (!res.ok) {
          throw new Error('Delete failed. Please check your network or configuration.');
        }
      } catch (err: any) {
        
        throw new Error('Delete failed. Please check your network or configuration.');
      }
    },
    async generateTitle(remoteId, messages) {
      try {
        const res = await tenantFetch(`/api/threads/${remoteId}/title`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(messages), 
        });
        if (!res.ok) {
          throw new Error('Generate title failed. Please check your network or configuration.');
        }
        const data = await res.json();
        return AssistantStream.fromByteStream(toByteStream(data.data.title) as ReadableStream<Uint8Array<ArrayBuffer>>, new PlainTextDecoder());

      } catch (err: any) {
        
        throw new Error('Generate title failed. Please check your network or configuration.');
      }
    },
  };
}


export const StableProvider: React.ComponentType<{ children?: React.ReactNode }> = ({
  children,
}) => {
  // This runs in the context of each thread
  const threadListItem = useThreadListItem();
  const remoteId = threadListItem.remoteId;
  const { tenantFetch } = useTenantFetch();
  const { setUsage, getUsage } = useTokenUsage();

  // Create thread-specific history adapter
  const history = useMemo<ThreadHistoryAdapter>(
    () => ({
      async load() {
        // Demo mode: no server thread store — start with an empty local thread.
        if (typeof window !== 'undefined' && isDemoSessionActive()) {
          return { headId: null, messages: [] };
        }
        if (!remoteId) return { headId: null, messages: [] };
        
        try {
          const res = await tenantFetch(`/api/threads/${remoteId}/messages`);

          if (!res.ok) throw new Error('Get config failed.');
          const result = await res.json();
          const messages = result.data;
          if (messages.length === 0) {
            return { headId: null, messages: [] };
          }
          msgParentIdMap.clear();

          let parentId = "";
          for (let i = 0; i < messages.length; i ++) {
            if (messages[i].local_id !== undefined && messages[i].local_id !== '')
            {
              msgParentIdMap.set(parentId, messages[i].local_id);
            } 
            parentId = messages[i].id;
            
            // Load token_usage from API response for assistant messages
            if (messages[i].role === 'assistant' && messages[i].token_usage) {
              const tokenUsage = messages[i].token_usage;
              if (tokenUsage && typeof tokenUsage === 'object') {
                setUsage(messages[i].id, {
                  prompt_tokens: tokenUsage.prompt_tokens || 0,
                  completion_tokens: tokenUsage.completion_tokens || 0,
                  total_tokens: tokenUsage.total_tokens || 0,
                });
              }
            }
          }
          console.log("load messages", messages, msgParentIdMap);

          const response = ExportedMessageRepository.fromArray(
            messages.map((m: any) => ({
              role: m.role as ThreadMessage['role'],
              content: m.content,
              attachments: m.attachments,
              id: m.id,
              createdAt: new Date(m.createdAt),
            })),
          );
          return response;
        } catch (error) {
          console.error('Error fetching threads:', error);
          return { headId: null, messages: [] };
        }
      },
      async append(message) {
        // Demo mode: no server thread store — skip persistence (history is
        // kept in the in-memory runtime for the session).
        if (typeof window !== 'undefined' && isDemoSessionActive()) {
          return;
        }
        if (!remoteId) {
          console.warn('Cannot save message - thread not initialized');
          while (isInitializing) {
            console.log(
              "thread isInitializing",
              isInitializing,
              initializedThreadId,
            );
            await delay(100);
          }
          console.log("initialized remoteId", initializedThreadId);
        }

        const remoteThreadId = remoteId ? remoteId : initializedThreadId;

        try {
          const url = `/api/threads/${remoteThreadId}/messages`;
          console.log('append message', message);
          
          let msgId = message.message.id;
          const pid = message.parentId || "";
          if (msgParentIdMap.has(pid)) {
            msgId = msgParentIdMap.get(pid) || "";
          }
          else {
            msgParentIdMap.set(pid, msgId);
          }

          // Get token_usage from context for assistant messages
          let tokenUsage = null;
          if (message.message.role === 'assistant') {
            const usage = getUsage(message.message.id);
            if (usage && usage.total_tokens > 0) {
              tokenUsage = usage;
            }
          }

          const response = await tenantFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              thread_id: remoteThreadId,
              role: message.message.role,
              attachments: message.message.attachments,
              content: message.message.content,
              local_id: msgId,
              token_usage: tokenUsage,
            }),
          });

          if (!response.ok) {
            throw new Error(`Failed to create thread: ${response.statusText}`);
          }
        } catch (error) {
          console.error('Error creating thread:', error);
          throw error;
        }
      },
    }),
    [remoteId, tenantFetch, setUsage, getUsage],
  );
  const adapters = useMemo(() => ({ history }), [history]);
  return (
    <RuntimeAdapterProvider adapters={adapters}>
      {children}
    </RuntimeAdapterProvider>
  );
};

// Extended options type with onUsage callback
export type PaiChatRuntimeOptions = EdgeRuntimeOptions & {
  onUsage?: (messageId: string, usage: TokenUsage) => void;
};

export const usePaiChatThreadRuntime = (options: PaiChatRuntimeOptions) => {
  const { onUsage, ...edgeOptions } = options;
  const { localRuntimeOptions, otherOptions } =
    splitLocalRuntimeOptions(edgeOptions);

  // load chat options
  const { model, enable_agent, enable_search, enable_chatdb, mcp_ids, kb_ids, user_id } = useChatOptions();
  const { tenantFetch } = useTenantFetch();
  // Recreate the thread adapter when the demo session appears/disappears: the
  // runtime mounts before sign-in (it wraps the whole app), so without this
  // dependency it would keep the session-gated remote adapter forever and
  // every thread call would 401 in demo mode.
  const { session: demoSession } = useDemoSession();

  const databaseAdapter = useMemo(
    () => createDatabaseAdapter(tenantFetch),
    [tenantFetch, demoSession],
  );

  const runtime = useRemoteThreadListRuntime({
    runtimeHook: function useRuntimeHook() {
      useThreadListItem(); // keep the hook call to scope the runtime to the thread item
      // NOTE: assistant-ui owns conversation history (persisted via /api/threads
      // and sent in `messages`). We intentionally do NOT send session_id, so the
      // backend won't ALSO prepend Redis session memory — that dual-history
      // injection bloated context and broke retry (replayed the prior tool trace
      // + a duplicated user message). Backend session memory remains available to
      // stateless API callers that pass session_id themselves.
      return useLocalThreadRuntime(
        new MyModelAdapter({...otherOptions, tenantFetch, onUsage, body: { model, enable_agent, enable_search, enable_chatdb, mcp_ids, kb_ids, user_id }}),
        localRuntimeOptions,
      );
    },
    adapter: {
      ...databaseAdapter,
      // The Provider component adds thread-specific adapters
      unstable_Provider: StableProvider,
    },
  });
  return runtime;
};


export function MyChatRuntimeProvider({ children }: { children: ReactNode }) {
  const { tenantFetch } = useTenantFetch();
  const { setUsage } = useTokenUsage();
  
  const runtime = usePaiChatThreadRuntime({
    api: `/api/chat/completions`,
    adapters: {
      attachments: useMemo(() => new UploadAttachmentAdapter(tenantFetch), [tenantFetch]),
    },
    onUsage: setUsage,
  });
  
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {children}
    </AssistantRuntimeProvider>
  )
}