import { DISCUSSION_TOPICS } from "./acp-mvp";
import type { DialogueTimer } from "./dialogue-timer";

type SessionTopic = {
  current_topic_id?: string | null;
  current_topic_index?: number | null;
  dialogue_started_at?: string | null;
};

export function getSessionTopicIndex(session: SessionTopic) {
  const byId = DISCUSSION_TOPICS.findIndex((topic) => topic.id === session.current_topic_id);
  if (byId >= 0) return byId;
  const index = session.current_topic_index;
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < DISCUSSION_TOPICS.length
    ? index : 0;
}

export function restoreSessionTimer(timer: DialogueTimer, session: SessionTopic, saved: unknown) {
  const topicIndex = getSessionTopicIndex(session);
  timer.reset(topicIndex);
  // The server owns the topic. A browser snapshot supplies durations only for that same topic.
  if (saved && typeof saved === "object" && "topicIndex" in saved && saved.topicIndex === topicIndex) {
    timer.restore(saved);
  }
  if (session.dialogue_started_at) timer.start();
  return timer.snapshot();
}
