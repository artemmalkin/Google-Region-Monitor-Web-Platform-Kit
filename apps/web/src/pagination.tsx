export type Page<T> = { items: T[]; nextOffset: number | null };
export const pageSize = 25;

export function Pagination({
  offset,
  nextOffset,
  onChange,
  size = pageSize,
  pages,
}: {
  offset: number;
  nextOffset: number | null;
  onChange(offset: number): void;
  size?: number;
  pages?: number;
}) {
  if (!offset && nextOffset === null) return null;
  return (
    <nav className="actions pagination" aria-label="Страницы списка">
      <button
        className="outline"
        type="button"
        disabled={!offset}
        onClick={() => onChange(Math.max(0, offset - size))}
      >
        Назад
      </button>
      <span>
        Страница {Math.floor(offset / size) + 1}
        {pages ? " из " + pages : ""}
      </span>
      <button
        className="outline"
        type="button"
        disabled={nextOffset === null}
        onClick={() => {
          if (nextOffset !== null) onChange(nextOffset);
        }}
      >
        Далее
      </button>
    </nav>
  );
}
