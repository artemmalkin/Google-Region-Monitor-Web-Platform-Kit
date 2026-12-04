export function ReportLinks({
  id,
  hasHtml,
  canExport,
  status,
}: {
  id: string;
  hasHtml: boolean;
  canExport: boolean;
  status: string;
}) {
  const path = "/api/v1/reports/" + encodeURIComponent(id) + "/content?format=";
  return (
    <div className="actions">
      {status !== "FAILED" && (
        <a
          href={"/?report=" + encodeURIComponent(id)}
          target="_blank"
          rel="noopener noreferrer"
        >
          Открыть отчёт
        </a>
      )}
      {canExport && status !== "FAILED" && (
        <>
          {hasHtml && <a href={path + "html&download=1"}>Скачать HTML</a>}
          <a href={path + "json"}>Скачать JSON</a>
          {hasHtml && <a href={path + "csv"}>Скачать CSV</a>}
        </>
      )}
    </div>
  );
}
