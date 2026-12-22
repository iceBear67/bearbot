import React from "react";
import { AssistantMessageView } from "./AssistantMessageView";
import {
  BashCardView,
  CustomMessageCard,
  InternalEntryCard,
  SessionDividerView,
  SummaryCardView,
} from "./SessionDivider";
import { UserMessageBubble } from "./UserMessageBubble";
import type { ChatItem, SessionImage } from "./parseSession";

interface SessionTimelineProps {
  items: ChatItem[];
  nowMs: number;
  streamingUserItem?: Extract<ChatItem, { kind: "user" }> | null;
  streamingAssistantItem?: Extract<ChatItem, { kind: "assistant" }> | null;
  streamingPhase?: string;
  onPreviewImage?: (img: SessionImage) => void;
}

export const SessionTimeline: React.FC<SessionTimelineProps> = ({
  items,
  nowMs,
  streamingUserItem,
  streamingAssistantItem,
  streamingPhase,
  onPreviewImage,
}) => (
  <>
    {items.map((item) => {
      switch (item.kind) {
        case "user":
          return <UserMessageBubble key={item.id} item={item} onPreviewImage={onPreviewImage} />;
        case "assistant":
          return (
            <AssistantMessageView
              key={item.id}
              item={item}
              nowMs={nowMs}
              onPreviewImage={onPreviewImage}
            />
          );
        case "divider":
          return <SessionDividerView key={item.id} item={item} />;
        case "summary":
          return <SummaryCardView key={item.id} item={item} />;
        case "bash":
          return <BashCardView key={item.id} item={item} />;
        case "custom":
          return <CustomMessageCard key={item.id} item={item} onPreviewImage={onPreviewImage} />;
        case "internal":
          return <InternalEntryCard key={item.id} item={item} />;
      }
    })}

    {streamingUserItem && (
      <UserMessageBubble item={streamingUserItem} streaming onPreviewImage={onPreviewImage} />
    )}

    {streamingAssistantItem && (
      <AssistantMessageView
        item={streamingAssistantItem}
        nowMs={nowMs}
        streaming
        streamingPhase={streamingPhase}
        onPreviewImage={onPreviewImage}
      />
    )}
  </>
);
