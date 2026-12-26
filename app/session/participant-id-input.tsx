"use client";
import { useLocalizedUi } from "./localized-ui";
import { useEffect, useId, useState, type KeyboardEvent, type Ref } from "react";

type ParticipantIdSuggestion = {
  id: string;
  participantCode: string;
};

export function ParticipantIdInput(props: {
  inputRef: Ref<HTMLInputElement>;
  value: string;
  savedCode: string | null | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onSelect: (suggestion: ParticipantIdSuggestion) => void;
}) {
  const ui = useLocalizedUi();
  const listId = useId();
  const [searchOpen, setSearchOpen] = useState(false);
  const [result, setResult] = useState<{
    query: string;
    suggestions: ParticipantIdSuggestion[];
  } | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const query = props.value === props.savedCode ? "" : props.value.trim();
  const canSearch = searchOpen && !props.disabled;
  const suggestions = canSearch && result?.query === query ? result.suggestions : [];
  const activeSuggestion = suggestions[activeIndex];

  useEffect(() => {
    if (!canSearch) return;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query });
        const response = await fetch(`/api/session/participant-codes?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Failed to search participant codes");
        const data = (await response.json()) as { suggestions: ParticipantIdSuggestion[] };
        if (!controller.signal.aborted) setResult({ query, suggestions: data.suggestions });
      } catch {
        if (!controller.signal.aborted) setResult(null);
      }
    }, query ? 180 : 0);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canSearch, query]);

  useEffect(() => {
    if (activeSuggestion) {
      document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, activeSuggestion, listId]);

  function closeSuggestions() {
    setSearchOpen(false);
    setResult(null);
    setActiveIndex(-1);
  }

  function selectSuggestion(suggestion: ParticipantIdSuggestion) {
    closeSuggestions();
    props.onSelect(suggestion);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setSearchOpen(true);
      if (!suggestions.length) return;
      const lastIndex = suggestions.length - 1;
      setActiveIndex((index) =>
        event.key === "ArrowDown"
          ? Math.min(index + 1, lastIndex)
          : index <= 0 ? lastIndex : index - 1,
      );
      return;
    }

    if (event.key === "Enter" && activeSuggestion) {
      event.preventDefault();
      selectSuggestion(activeSuggestion);
      return;
    }

    if (event.key === "Escape" && searchOpen) {
      event.preventDefault();
      closeSuggestions();
      return;
    }

    props.onKeyDown(event);
  }

  return ui((
    <div className="relative w-[180px] max-w-full">
      <input
        ref={props.inputRef}
        role="combobox"
        aria-label="参加者ID"
        aria-autocomplete="list"
        aria-expanded={suggestions.length > 0}
        aria-controls={suggestions.length ? listId : undefined}
        aria-activedescendant={activeSuggestion ? `${listId}-${activeIndex}` : undefined}
        autoComplete="off"
        value={props.value}
        onFocus={() => setSearchOpen(true)}
        onBlur={closeSuggestions}
        onChange={(event) => {
          setSearchOpen(true);
          setActiveIndex(-1);
          props.onChange(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        placeholder="参加者ID"
        className="block h-8 w-full rounded-md border border-emerald-300 bg-white px-2 text-[13px] font-black text-stone-950 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 disabled:bg-stone-100 disabled:text-stone-400"
        disabled={props.disabled}
      />
      {suggestions.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="作成済みの参加者ID"
          className="absolute inset-x-0 top-full z-30 mt-1 max-h-60 overflow-y-auto rounded-md border border-stone-200 bg-white py-1 shadow-lg"
        >
          {suggestions.map((suggestion, index) => (
            <li
              key={suggestion.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className="cursor-pointer break-all px-2 py-1.5 text-[13px] font-bold text-stone-950 hover:bg-emerald-50 aria-selected:bg-emerald-100"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => selectSuggestion(suggestion)}
            >
              <span data-preserve-language>{suggestion.participantCode}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  ));
}
