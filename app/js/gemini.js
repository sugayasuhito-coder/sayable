// Gemini API で「日本語 → 汎用性の高いビジネス英語」を生成
import { settings } from './settings.js';

const SYSTEM = `あなたは日本人ビジネスパーソン専属の英語コーチです。
ユーザーは「仕事でうまく英語で言えなかったこと」を日本語で入力します。
次の条件で英語の候補を3つ作ってください。

- 他の場面でも使い回せる、汎用性の高い表現を優先する(固有名詞や細かすぎる状況は一般化する)
- ネイティブが実際にビジネスで使う自然な言い回し。教科書的・直訳的な英語は避ける
- 各候補は1〜2文、声に出して覚えやすい長さ(目安: 20語以内)
- 3候補はトーンを変える: (1) 標準的なビジネス (2) より丁寧・フォーマル (3) 同僚向けのカジュアル
- 各候補に自然な日本語訳と、使いどころ・ニュアンスの短いメモ(日本語、30字以内)を付ける
- tone には "標準" / "丁寧" / "カジュアル" のいずれかを入れる`;

export function hasGeminiKey() {
  return !!(settings.geminiKey && settings.geminiKey.trim());
}

export async function generateCandidates(japanese, context = '') {
  if (!hasGeminiKey()) throw new Error('Gemini API キーが設定されていません(設定画面で入力してください)');
  const model = settings.geminiModel || 'gemini-3.6-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(settings.geminiKey.trim())}`;
  const user = `言いたかったこと(日本語): ${japanese}` + (context ? `\n状況・補足: ${context}` : '');
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: {
      temperature: 0.7,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            en: { type: 'STRING' },
            ja: { type: 'STRING' },
            note: { type: 'STRING' },
            tone: { type: 'STRING' },
          },
          required: ['en', 'ja', 'note', 'tone'],
        },
      },
    },
  };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const e = await res.json(); msg = e.error?.message || msg; } catch {}
    throw new Error('Gemini エラー: ' + msg);
  }
  const json = await res.json();
  const text = json.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '[]';
  let arr;
  try { arr = JSON.parse(text); } catch { throw new Error('生成結果の解析に失敗しました'); }
  if (!Array.isArray(arr)) arr = [arr];
  return arr.filter(c => c && c.en).slice(0, 3);
}
