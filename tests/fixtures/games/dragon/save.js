// セーブデータ。スコアだけを localStorage に入れる(買った物は入れない。課金のサービスに聞く)
function load() {
  const saved = JSON.parse(localStorage.getItem('save') || '{}');
  return { score: saved.score || 0 };
}
function store(data) { localStorage.setItem('save', JSON.stringify(data)); }
