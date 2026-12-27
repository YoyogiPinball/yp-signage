/* yp-slideshow — ~/signage/slides 以下の画像を巡回表示する自作スライドショー。
 * MMM-ImageSlideshow を参考にした最小実装。画像の実体は node_helper が
 * /yp-slideshow/images で静的配信し、ここではその URL を順に差し替えて表示する。
 * モジュールの枠は残し、表示できる状態になった次の画像だけを上に重ねる。
 *
 * 「どの画像を出すか」は持たない。並び・現在位置・再生状態は playback.js（同じフォルダ）
 * に分けてあり、ここは返ってきた指示（画像が変わったか・タイマーを張り直すか）を
 * DOM とタイマーへ落とすだけ。分けてあるのは、モードの組み合わせが増えても
 * 画面を起動せずにテストできるようにするため（tests/playback.test.js）。
 * 配布先: ~/MagicMirror/modules/yp-slideshow/
 */

// 右クリックメニューに出す現在値の表示名。設定値そのもの（shuffle / all）を出しても、
// 画面の前に立った人には何が起きるか分からない。
const YP_ORDER_LABELS = { sequential: "ファイル名順", shuffle: "シャッフル" };
const YP_REPEAT_LABELS = { none: "最後で止まる", all: "全部くり返す", one: "1枚のまま" };
// 押すたびに次の値へ回す。選択肢が2〜3個しかないので、階層メニューにするより速い。
const YP_ORDER_CYCLE = { sequential: "shuffle", shuffle: "sequential" };
const YP_REPEAT_CYCLE = { all: "none", none: "one", one: "all" };

Module.register("yp-slideshow", {
	defaults: {
		demo: false, // デモモード。imageDir 未指定なら同梱の samples/ を表示する
		imageDir: null, // null なら node_helper 側の既定 ~/signage/slides（サブフォルダも再帰で拾う）
		logPath: null, // 表示履歴の書き出し先。null なら node_helper 側の既定 ~/signage/r5-now.log
		slideInterval: 8000, // 1枚の表示時間(ms)
		fadeSpeed: 1200, // 切替時のフェード時間(ms)
		orderMode: "shuffle", // sequential = ファイル名の自然順 / shuffle = 一巡内で重複しない順
		repeatMode: "all", // none = 末尾で自動送りを終える / all = 先頭へ戻る / one = 1枚に留まる
		refreshInterval: 10 * 60 * 1000, // 画像一覧を取り直す間隔(ms)
		contextMenu: true, // 画面を右クリックで操作メニューを出す
		// メニューに「終了」を出すか。窓を閉じたときの終了は yp-quit-on-close が扱う。
		allowQuit: true,
	},

	getStyles() {
		return ["yp-slideshow.css"];
	},

	// 再生の状態機械。node_helper（Node 側）とテストも同じファイルを読むので、
	// 並び順や末尾の扱いが画面とテストで食い違わない。
	getScripts() {
		return [this.file("playback.js")];
	},

	start() {
		this.pb = createPlayback({
			orderMode: this.config.orderMode,
			repeatMode: this.config.repeatMode,
		});
		this.stage = document.createElement("div");
		this.stage.className = "mmm-r5";
		this.stage.textContent = "画像なし (~/signage/slides)";
		this.visible = null;
		this.pending = null;
		this.preloaded = null;
		this.timer = null;
		this.lastLogged = null; // 直近で r5-now.log に記録した画像URL（同じ画像の二重記録を防ぐ）
		this.lastShot = null; // 直近で縮小画像を送った画像URL（バッジ描画のたびに作り直さない）
		this.allBroken = false; // 並びの全画像が読めない状態か（バッジの文言に使う）
		this.badge = null;
		this.requestImages();
		setInterval(() => this.requestImages(), this.config.refreshInterval);
		// ←/→ で手動送り（1枚戻る/進む）。手動操作後もオート巡回は継続する。
		document.addEventListener("keydown", (e) => {
			if (e.key === "ArrowRight") this.control("next");
			else if (e.key === "ArrowLeft") this.control("prev");
			else if (e.key === "Escape") this.closeMenu();
		});
		if (this.config.contextMenu) this.setupMenu();
	},

	// playback の戻り値を画面へ落とす唯一の場所。入口（キー・メニュー・HTTP）ごとに
	// 書くと、バッジの出し忘れやタイマーの二重張りが入口ごとにずれて出る。
	apply(res) {
		this.allBroken = res.allBroken;
		if (res.changed) {
			this.showCurrent(res.reason);
		} else if (!this.pb.canSchedule()) {
			this.cancelNext();
		} else if (res.schedule && !this.pending) {
			this.scheduleNext();
		}
		// 画像一覧を取り直しても中身が同じなら、既存の予約をそのまま使う。
		this.renderStatusBadge();
	},

	// --- 右クリックメニュー ---------------------------------------------
	setupMenu() {
		this.menu = null;
		document.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			this.openMenu(e.clientX, e.clientY);
		});
		// メニュー外を左クリックしたら閉じる。メニュー自身のクリックは項目側で止める。
		document.addEventListener("click", () => this.closeMenu());
	},

	openMenu(x, y) {
		this.closeMenu();
		const menu = document.createElement("div");
		menu.className = "yp-menu";
		menu.addEventListener("click", (e) => e.stopPropagation());

		// 上バーの板の切り替えはメニューに出さない。日常的に触るものではなく、
		// 必要なときは `mm-ctl.sh topbar` から叩ける（control() 側には残してある）。
		const status = this.pb.status();
		const items = [
			["次へ", () => this.control("next")],
			["前へ", () => this.control("prev")],
		];
		if (status === "ended") {
			// 一巡を終えた後に「再開」を押しても、そこが末尾なのですぐまた終わる。
			// 押しても何も起きない項目を出す代わりに、最初から流し直す項目に差し替える。
			items.push(["最初から再生", () => this.control("restart")]);
		} else {
			items.push([status === "paused" ? "再開" : "一時停止", () => this.control("toggle")]);
		}
		// 並び順とくり返しは、いまの値をラベルに出して押すたび切り替える。
		items.push([`並び順: ${YP_ORDER_LABELS[this.pb.orderMode()]}`, () => this.control("order", YP_ORDER_CYCLE[this.pb.orderMode()])]);
		items.push([`くり返し: ${YP_REPEAT_LABELS[this.pb.repeatMode()]}`, () => this.control("repeat", YP_REPEAT_CYCLE[this.pb.repeatMode()])]);

		for (const [label, fn] of items) {
			menu.appendChild(this.makeMenuItem(label, () => { fn(); this.closeMenu(); }));
		}

		if (this.config.allowQuit) {
			const sep = document.createElement("div");
			sep.className = "yp-menu-sep";
			menu.appendChild(sep);
			// 1クリックで終了する。右クリックしてから項目を選ぶまでに2手あるので、
			// 触るつもりが無いのに押してしまう状況は考えにくい。
			const quit = this.makeMenuItem("終了", () => {
				this.sendSocketNotification("YP_SLIDESHOW_QUIT");
				this.closeMenu();
			});
			quit.classList.add("yp-menu-danger");
			menu.appendChild(quit);
		}

		document.body.appendChild(menu);
		// 画面の端で切れないよう、はみ出すぶんだけ内側へ寄せる。
		const r = menu.getBoundingClientRect();
		menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + "px";
		menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + "px";
		this.menu = menu;
	},

	// 状態バッジ（一時停止中・再生終了・画像を読めない）。メニューと同じく body 直下に置く。
	// このモジュールは fullscreen_below（他のモジュールの下に敷く領域）にいるため、
	// wrapper の中に入れると背景と一緒に最背面へ回り、下バーやぼかしの裏に隠れる。
	renderStatusBadge() {
		if (this.badge) {
			this.badge.remove();
			this.badge = null;
		}
		const text = this.badgeText();
		if (!text) return;
		const badge = document.createElement("div");
		badge.className = "yp-badge";
		badge.textContent = text;
		document.body.appendChild(badge);

		// 下バー（配信予定）に重ならない高さへ逃がす。バーの高さは列数と行数で変わるので、
		// 決め打ちにせずその場で測る。バーが無い・畳まれている構成では画面の下端に置く。
		const bar = document.querySelector(".region.bottom.bar");
		const rect = bar ? bar.getBoundingClientRect() : null;
		if (rect && rect.height > 0) {
			badge.style.bottom = Math.round(window.innerHeight - rect.top + 12) + "px";
		}
		this.badge = badge;
	},

	// 「止まっている」だけでは、利用者が止めたのか一巡を終えたのか区別できない。
	// 何が起きて止まっているのかを文言で分ける。
	badgeText() {
		if (this.allBroken) return "⚠ 画像を読み込めません";
		if (this.pb.status() === "paused") return "❙❙ 一時停止中";
		if (this.pb.status() === "ended") return "■ 再生終了";
		return "";
	},

	makeMenuItem(label, onClick) {
		const item = document.createElement("div");
		item.className = "yp-menu-item";
		item.textContent = label;
		item.addEventListener("click", onClick);
		return item;
	},

	closeMenu() {
		if (this.menu) {
			this.menu.remove();
			this.menu = null;
		}
	},

	// 外部操作の入口。キー・右クリックメニュー・node_helper の
	// /yp-slideshow/control/<cmd>[/<値>] がすべてここを通る。
	control(cmd, value) {
		switch (cmd) {
			case "pause":
				this.apply(this.pb.pause());
				break;
			case "resume":
				// 一巡を終えた後（ended）は何も起きない。最初から見たいときは restart。
				this.apply(this.pb.resume());
				break;
			case "toggle":
				this.control(this.pb.status() === "playing" ? "pause" : "resume");
				break;
			case "next":
				this.apply(this.pb.step(1));
				break;
			case "prev":
				this.apply(this.pb.step(-1));
				break;
			case "restart":
				this.apply(this.pb.restart());
				break;
			case "order":
				this.apply(this.pb.setOrderMode(value));
				break;
			case "repeat":
				this.apply(this.pb.setRepeatMode(value));
				break;
			case "topbar":
				// 上バーの板を一時的に出す/消すトグル。既定は透明で、CSS の
				// body.topbar-on ルールが付いている間だけ板が出る。
				document.body.classList.toggle("topbar-on");
				break;
			case "plate":
				// 時計の板の濃さ（%）を実行中に差し替える。custom.css の :root に置いた
				// --clock-plate-alpha を上書きするだけなので、再起動もフェードも起きない。
				// 値の検証は node_helper 側で済ませてある（0〜100 の整数か "reset"）。
				// reset で上書きを外し、custom.css の既定値へ戻す。
				// ここでの上書きはメモリ上だけなので、MagicMirror を再起動すると既定に戻る。
				if (value === "reset") {
					document.documentElement.style.removeProperty("--clock-plate-alpha");
				} else {
					document.documentElement.style.setProperty("--clock-plate-alpha", String(Number(value) / 100));
				}
				break;
		}
	},

	// node_helper に最新の画像一覧を要求する。
	requestImages() {
		// 置き場所の設定（imageDir / logPath）はここでまとめて helper へ渡す。helper は
		// ディスクを触る側なので、パスの既定値も helper 側が持つ（null なら既定に落ちる）。
		this.sendSocketNotification("YP_SLIDESHOW_GET_IMAGES", {
			demo: !!this.config.demo, // true かつ imageDir 未指定なら同梱の samples/ を見る
			imageDir: this.config.imageDir,
			logPath: this.config.logPath,
		});
	},

	socketNotificationReceived(notification, payload) {
		if (notification === "YP_SLIDESHOW_CONTROL") {
			this.control(payload.cmd, payload.value);
			return;
		}
		if (notification !== "YP_SLIDESHOW_IMAGES") return;
		// 並びの作り直し・現在位置の貼り直しは playback 側の仕事。ここでは結果を画面へ流す。
		this.apply(this.pb.setImages(payload.images || []));
	},

	cancelNext() {
		clearTimeout(this.timer);
		clearTimeout(this.preloadTimer);
		this.preloaded?.discard();
		this.preloaded = null;
	},

	scheduleNext() {
		this.cancelNext();
		const rev = this.pb.revision();
		const interval = this.config.slideInterval;
		const next = this.pb.nextAutomatic();
		if (next) {
			// 短い間隔でも、少なくとも前半は表示中の画像だけに使う。
			const lead = Math.min(5000, interval / 2);
			this.preloadTimer = setTimeout(() => {
				if (rev === this.pb.revision()) this.preloaded = this.prepareSlide(next);
			}, interval - lead);
		}
		this.timer = setTimeout(() => {
			if (rev === this.pb.revision()) this.apply(this.pb.advance());
		}, interval);
	},

	// --- リモコン用の縮小画像 -------------------------------------------
	// 画面に出した1枚を小さく作り直して node_helper へ渡す。ここでしか作れない。
	// node_helper（Node 側）は画像を読み込む手段を持たず、リモコン（8081番）からは
	// 画像を配信している 8080番が見えないため、表示した瞬間のブラウザが唯一の入口になる。
	scaleToJpeg(img, maxSide, quality) {
		const longest = Math.max(img.naturalWidth, img.naturalHeight) || 1;
		const scale = Math.min(1, maxSide / longest);
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
		canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
		const context = canvas.getContext("2d");
		// 透過 PNG をそのまま JPEG にすると透明部分が真っ黒に沈む。画面と同じ黒で埋める。
		context.fillStyle = "#000";
		context.fillRect(0, 0, canvas.width, canvas.height);
		context.drawImage(img, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL("image/jpeg", quality);
	},

	// フェードが終わってから作る。4K の画像だと縮小に数百ミリ秒かかることがあり、
	// 切り替えの最中に走らせると画面の動きが引っかかる。
	captureShots(img, url) {
		if (this.lastShot === url) return;
		clearTimeout(this.shotTimer);
		this.shotTimer = setTimeout(() => {
			if (this.pb.current() !== url) return; // 待っている間に次の画像へ進んでいた
			let shots;
			try {
				shots = {
					thumb: this.scaleToJpeg(img, 160, 0.6), // 一覧に並べる小さい版
					preview: this.scaleToJpeg(img, 1080, 0.8), // タップで開く拡大版
				};
			} catch (e) {
				// 縮小に失敗しても表示は続ける。リモコンはその1枚だけ名前表示になる。
				console.warn(`[yp-slideshow] 縮小画像を作れません: ${e.message}`);
				return;
			}
			this.lastShot = url;
			this.sendSocketNotification("YP_SLIDESHOW_SHOTS", { url, ...shots });
		}, this.config.fadeSpeed);
	},

	getDom() {
		return this.stage;
	},

	prepareSlide(url) {
		const layer = document.createElement("div");
		layer.className = "mmm-r5-slide";
		const bg = document.createElement("img");
		bg.className = "mmm-r5-bg";
		const img = document.createElement("img");
		img.className = "mmm-r5-img";
		layer.append(bg, img);
		bg.src = url;
		img.src = url;
		// 先読み中の失敗は表示順が来たときに処理する。先に進めると今の画像が短くなる。
		const ready = Promise.all([bg.decode(), img.decode()]).then(() => true, () => false);
		function discard() {
			bg.removeAttribute("src");
			img.removeAttribute("src");
		}
		return { url, layer, img, ready, discard };
	},

	async showCurrent(reason) {
		const url = this.pb.current();
		const prepared = this.preloaded?.url === url ? this.preloaded : null;
		if (prepared) this.preloaded = null;
		this.cancelNext();
		this.pending?.discard();
		if (!url) {
			this.pending = null;
			this.visible = null;
			this.stage.textContent = "画像なし (~/signage/slides)";
			return;
		}

		const slide = prepared || this.prepareSlide(url);
		this.pending = slide;
		// 起動時は従来どおり、読み込みを始めたらすぐに1枚目を画面に置く。
		if (!this.visible) this.stage.replaceChildren(slide.layer);
		// 応答が途絶えても自動送りを止めない。先読みした時間は待ち時間に含めない。
		let timeout;
		const expired = new Promise((resolve) => {
			timeout = setTimeout(() => resolve(false), 15000);
		});
		const ready = await Promise.race([slide.ready, expired]);
		clearTimeout(timeout);
		// 連打で同じ画像へ戻った場合も、最後に要求した分だけを採用する。
		if (this.pending !== slide) return;
		this.pending = null;
		this.recordCurrent(url, reason);
		if (!ready) {
			slide.discard();
			this.sendSocketNotification("YP_SLIDESHOW_BROKEN", { url });
			this.lastLogged = null;
			this.lastShot = null;
			const result = this.pb.markBroken(url, this.visible?.url);
			if (!result.changed && !result.allBroken && this.visible?.url === result.url) {
				// 末尾の失敗で画面に残った画像を、リモコンでも表示中に戻す。
				this.recordCurrent(result.url, "alt");
				this.captureShots(this.visible.img, result.url);
			}
			this.apply(result);
			return;
		}

		const previous = this.visible;
		this.visible = slide;
		const duration = this.config.fadeSpeed;
		this.fade?.cancel();
		if (previous && duration > 0 && previous.url !== url) {
			// 途中で手動送りされたら直前の画像を不透明に戻し、重ねる枚数を2枚に保つ。
			this.stage.replaceChildren(previous.layer, slide.layer);
			this.fade = slide.layer.animate([{ opacity: 0 }, { opacity: 1 }], {
				duration,
				easing: "ease-in-out",
			});
			this.fade.onfinish = () => {
				previous.layer.remove();
				this.fade = null;
			};
		} else {
			this.stage.replaceChildren(slide.layer);
		}
		this.captureShots(slide.img, url);
		this.apply(this.pb.markShown());
	},

	recordCurrent(url, reason) {
		if (url === this.lastLogged) return;
		this.lastLogged = url;
		this.sendSocketNotification("YP_SLIDESHOW_NOW", {
			url,
			reason,
			position: this.pb.position(),
			total: this.pb.size(),
		});
	},
});
