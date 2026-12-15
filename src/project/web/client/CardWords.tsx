// The person's own words on a question card: a supplement to the option they press, or the whole
// answer when no option fits. Used by the card in the conversation and by the decision queue.
import { Button } from "./ui/index.tsx";

export const CARD_WORDS_LIMIT = 8000;

export function CardWords({
  card,
  value,
  onChange,
  onSubmit,
  disabled,
  pending,
}: {
  card: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled: boolean;
  pending: boolean;
}) {
  const id = `card-words-${card}`;
  const blank = value.trim() === "";
  return (
    <div className="card-words">
      <label htmlFor={id} className="card-words-label">
        自由記述（任意）
      </label>
      <textarea
        id={id}
        name="text"
        rows={2}
        maxLength={CARD_WORDS_LIMIT}
        value={value}
        disabled={disabled}
        placeholder="選択肢に合わないときや、補足があるときに書く"
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (
            !e.nativeEvent.isComposing &&
            (e.ctrlKey || e.metaKey) &&
            e.key === "Enter" &&
            !blank
          ) {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="card-words-actions">
        <p id={`${id}-hint`} className="card-words-hint">
          書いてから番号を押すと補足として、下のボタンなら文だけで答えます
        </p>
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || blank}
          pending={pending ? "回答中…" : undefined}
          onClick={onSubmit}
        >
          文だけで答える
        </Button>
      </div>
    </div>
  );
}

// The words as the server takes them: nothing when only spaces were typed.
export function cardWords(value: string): string | undefined {
  return value.trim() === "" ? undefined : value;
}
