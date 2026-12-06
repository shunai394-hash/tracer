(() => {
  "use strict";
  const panel = document.createElement("section");
  panel.className = "panel";
  panel.id = "sfxLibraryPanel";
  panel.innerHTML = `
    <h2>効果音（SE）ライブラリ</h2>
    <p class="muted">着信音・通知音・生活音・環境音・足音・ドラマ演出音などを登録し、試聴できます。MP3 / WAV / OGG / M4A、1ファイル20MB以下。音源は既存の非公開BGM Storage内で別フォルダー管理します。</p>
    <div class="grid">
      <div><label for="sfxFiles">効果音ファイル（複数選択可）</label><input id="sfxFiles" type="file" accept=".mp3,.wav,.ogg,.m4a,audio/*" multiple></div>
      <div><label for="sfxCategory">カテゴリー</label><select id="sfxCategory">
        <option>電話・スマホ</option><option>生活音</option><option>人・場所</option><option>移動・乗り物</option><option>自然・天候</option><option>ドラマ・映画演出</option><option>機械・電子音</option><option>その他</option>
      </select></div>
    </div>
    <div class="grid"><button id="sfxUpload" type="button">選択した効果音を登録</button><button id="sfxRefresh" class="secondary" type="button">ライブラリを更新</button></div>
    <div class="grid"><div><label for="sfxFilter">カテゴリーで絞り込み</label><select id="sfxFilter"><option>すべて</option><option>電話・スマホ</option><option>生活音</option><option>人・場所</option><option>移動・乗り物</option><option>自然・天候</option><option>ドラマ・映画演出</option><option>機械・電子音</option><option>その他</option></select></div><div><label for="sfxSearch">効果音を検索</label><input id="sfxSearch" type="search" placeholder="着信音、固定電話、足音…"></div></div>
    <p id="sfxStatus" class="status" role="status" aria-live="polite">管理トークンを入力してライブラリを読み込んでください。</p>
    <div id="sfxItems"></div>
  `;
  const bgm = document.getElementById("bgmPanel");
  if (bgm) bgm.insertAdjacentElement("afterend", panel);
  else document.querySelector("main")?.append(panel);
  const $ = id => document.getElementById(id);
  const token = $("token");
  let sounds = [];
  const headers = () => ({ Authorization: "Bearer " + (token?.value || "").trim() });
  const status = value => { $("sfxStatus").textContent = value; };
  async function load() {
    if (!token?.value.trim()) { status("管理トークンを入力してください。"); return; }
    status("効果音を読み込み中…");
    try {
      const category = $("sfxFilter").value;
      const response = await fetch("/api/admin/ai-live/short-drama/sfx?category=" + encodeURIComponent(category), { headers: headers(), cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.detail || data.error || "読み込みに失敗しました");
      sounds = data.sounds || [];
      render();
      status(sounds.length + "件の効果音を読み込みました。" + (data.truncated ? " 表示上限に達しています。" : ""));
    } catch (error) { status("読み込み失敗: " + error.message); }
  }
  function render() {
    const query = $("sfxSearch").value.trim().toLocaleLowerCase("ja");
    const items = sounds.filter(sound => (sound.title + " " + sound.category).toLocaleLowerCase("ja").includes(query));
    $("sfxItems").replaceChildren();
    if (!items.length) { $("sfxItems").textContent = "該当する効果音はありません。"; return; }
    for (const sound of items) {
      const row = document.createElement("div");
      row.className = "line";
      const info = document.createElement("div");
      const title = document.createElement("strong"); title.textContent = sound.title;
      const meta = document.createElement("p"); meta.className = "muted"; meta.textContent = sound.category;
      info.append(title, meta);
      const player = document.createElement("audio"); player.controls = true; player.preload = "none"; player.src = sound.url;
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "secondary"; remove.textContent = "削除";
      remove.addEventListener("click", async () => {
        if (!confirm("「" + sound.title + "」を効果音ライブラリから削除しますか？")) return;
        try {
          const response = await fetch("/api/admin/ai-live/short-drama/sfx", { method: "DELETE", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ name: sound.name }) });
          const data = await response.json(); if (!response.ok || !data.ok) throw new Error(data.detail || data.error || "削除に失敗しました");
          await load();
        } catch (error) { status("削除失敗: " + error.message); }
      });
      row.append(info, player, remove); $("sfxItems").append(row);
    }
  }
  async function upload() {
    const files = Array.from($("sfxFiles").files || []);
    if (!files.length) { status("登録する音源を選択してください。"); return; }
    if (!token?.value.trim()) { status("管理トークンを入力してください。"); return; }
    $("sfxUpload").disabled = true;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        status((i + 1) + "/" + files.length + " 登録中: " + file.name);
        const prepared = await fetch("/api/admin/ai-live/short-drama/sfx", {
          method: "POST", headers: { ...headers(), "Content-Type": "application/json" },
          body: JSON.stringify({ action: "prepare", fileName: file.name, size: file.size, contentType: file.type, category: $("sfxCategory").value })
        });
        const data = await prepared.json();
        if (!prepared.ok || !data.ok) throw new Error(data.detail || data.message || data.error || "アップロード準備に失敗しました");
        const uploaded = await fetch(data.upload.url, { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream", "x-upsert": "false" }, body: file });
        if (!uploaded.ok) throw new Error(file.name + " のStorageアップロードに失敗しました (HTTP " + uploaded.status + ")");
      }
      $("sfxFiles").value = "";
      status(files.length + "件を登録しました。");
      await load();
    } catch (error) { status("登録失敗: " + error.message); }
    finally { $("sfxUpload").disabled = false; }
  }
  $("sfxUpload").addEventListener("click", upload);
  $("sfxRefresh").addEventListener("click", load);
  $("sfxFilter").addEventListener("change", load);
  $("sfxSearch").addEventListener("input", render);
  token?.addEventListener("change", load);
  token?.addEventListener("keydown", event => { if (event.key === "Enter") load(); });
})();