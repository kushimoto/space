// app/routes/privacy.tsx — プライバシーポリシーの公開ページ（ログイン不要）
import { LegalDocumentView } from "~/components/legal-document";
import { PRIVACY } from "~/content/legal";

export function meta() {
  return [{ title: "プライバシーポリシー | Space" }];
}

export default function Privacy() {
  return <LegalDocumentView doc={PRIVACY} />;
}
