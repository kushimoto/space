// app/routes/terms.tsx — 利用規約の公開ページ（ログイン不要）
import { LegalDocumentView } from "~/components/legal-document";
import { TERMS } from "~/content/legal";

export function meta() {
  return [{ title: "利用規約 | Space" }];
}

export default function Terms() {
  return <LegalDocumentView doc={TERMS} />;
}
