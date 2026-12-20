import { useState } from "react";

const countryCodes =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(
    " ",
  );
const resultCodes =
  "ar bg ca zh-CN zh-TW hr cs da nl en et fi fr de el he hu is id it ja ko lv lt no pl pt ro ru sr sk sl es sv th tr vi".split(
    " ",
  );
const interfaceCodes = [
  ...resultCodes,
  ..."af am az be bn bs cy en-GB eo es-419 eu fa fil fr-CA ga gl gu hi hy ka kk km kn ky la lo mk ml mn mr ms mt ne pa pt-BR pt-PT si sq sw ta te tg tk uk ur uz zu".split(
    " ",
  ),
].filter((code) => /^[a-z]{2}(?:-.*)?$/.test(code));
const countries = new Intl.DisplayNames(["ru"], { type: "region" });
const languages = new Intl.DisplayNames(["ru"], { type: "language" });
const collator = new Intl.Collator("ru");

function display(names: Intl.DisplayNames, code: string) {
  try {
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

export function countryName(code?: string) {
  return code ? display(countries, code.toUpperCase()) : "";
}

export function languageName(code: string) {
  return display(languages, code.replace(/^lang_/i, "").replace(/^iw$/i, "he"));
}

function options(codes: string[], label: (code: string) => string) {
  return codes
    .map((code) => ({ code, label: label(code) }))
    .sort((a, b) => collator.compare(a.label, b.label));
}

const regionChoices = options(countryCodes, countryName);
const interfaceChoices = options(interfaceCodes, languageName);
const resultChoices = options(resultCodes, languageName);
type Option = { code: string; label: string };

function NamedChoices({
  choices,
  current = "",
}: {
  choices: Option[];
  current?: string;
}) {
  const unknown = current && !choices.some(({ code }) => code === current);
  return (
    <>
      {unknown && <option value={current}>{current} · текущее значение</option>}
      {choices.map(({ code, label }) => (
        <option value={code} key={code}>
          {label} ({code})
        </option>
      ))}
    </>
  );
}

export function CountryChoices({ current }: { current?: string }) {
  return <NamedChoices choices={regionChoices} current={current} />;
}

export function RegionSelect({
  value = "",
  onValue,
}: {
  value?: string;
  onValue?(code: string): void;
}) {
  return (
    <label>
      Страна поиска
      <select
        name="region"
        aria-label="Страна поиска"
        defaultValue={value}
        onChange={(event) => onValue?.(event.target.value)}
      >
        <option value="">Не ограничивать по стране</option>
        <NamedChoices choices={regionChoices} current={value} />
      </select>
    </label>
  );
}

export function InterfaceLanguageSelect({
  value = "",
  onValue,
}: {
  value?: string;
  onValue?(code: string): void;
}) {
  const [custom, setCustom] = useState(
    Boolean(value && !interfaceCodes.includes(value)),
  );
  const [code, setCode] = useState(value);
  return (
    <div className="stack compact interface-language-picker">
      <label>
        Язык интерфейса
        <select
          aria-label="Язык интерфейса"
          name={custom ? undefined : "interfaceLang"}
          defaultValue={custom ? "@custom" : value}
          onChange={(event) => {
            const chosen = event.target.value;
            setCustom(chosen === "@custom");
            if (chosen === "@custom") onValue?.(code);
            else onValue?.(chosen);
          }}
        >
          <option value="">Автоматически</option>
          <NamedChoices choices={interfaceChoices} />
          <option value="@custom">Ввести код вручную…</option>
        </select>
      </label>
      {custom && (
        <label>
          Код языка интерфейса
          <input
            name="interfaceLang"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              onValue?.(event.target.value);
            }}
            maxLength={35}
            placeholder="Например, es-419"
          />
        </label>
      )}
    </div>
  );
}

export function ResultLanguages({
  value,
  onValue,
}: {
  value?: string | string[];
  onValue?(value: string): void;
}) {
  const initial = Array.isArray(value) ? value.join(", ") : (value ?? "");
  const normalize = (code: string) =>
    code
      .replace(/^lang_/i, "")
      .replace(/^iw$/i, "he")
      .toLowerCase();
  const [selected, setSelected] = useState(() =>
    initial.split(/[,;|\s]+/).filter(Boolean),
  );
  const [changed, setChanged] = useState(false);
  function update(items: string[]) {
    setChanged(true);
    setSelected(items);
    onValue?.(items.join(", "));
  }
  return (
    <div className="stack compact language-picker">
      <label>
        Языки результатов
        <select
          aria-label="Языки результатов"
          value=""
          onChange={(event) => {
            const code = event.target.value;
            if (!code) return;
            update([...selected, code]);
          }}
        >
          <option value="">
            {selected.length ? "Добавить язык…" : "Любые языки · выбрать…"}
          </option>
          <NamedChoices
            choices={resultChoices.filter(
              ({ code }) =>
                !selected.some((item) => normalize(item) === normalize(code)),
            )}
          />
        </select>
      </label>
      <input
        type="hidden"
        name="resultLangs"
        value={changed ? selected.join(", ") : initial}
      />
      {selected.length > 0 && (
        <ul className="picked-languages">
          {selected.map((code, index) => (
            <li key={code + index}>
              <button
                type="button"
                className="outline"
                aria-label={"Убрать язык " + languageName(code)}
                onClick={() => {
                  update(selected.filter((_, position) => position !== index));
                }}
              >
                {languageName(code)} <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ProfileGroupSelect({
  value = "",
  choices,
}: {
  value?: string;
  choices: string[];
}) {
  const [create, setCreate] = useState(false);
  return (
    <div className="stack compact">
      <label>
        Группа профилей
        <select
          aria-label="Группа профилей"
          name={create ? undefined : "profileGroup"}
          defaultValue={value}
          onChange={(event) => setCreate(event.target.value === " ")}
        >
          <option value="">Без группы</option>
          {[...new Set([value, ...choices])].filter(Boolean).map((group) => (
            <option key={group} value={group}>
              {group}
            </option>
          ))}
          <option value=" ">Создать новую группу…</option>
        </select>
      </label>
      {create && (
        <label>
          Название новой группы
          <input name="profileGroup" maxLength={80} required />
        </label>
      )}
    </div>
  );
}
