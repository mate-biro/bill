# Biliárd app v2 – kamerás golyókövetés

## Prompt az új sessionhöz

> Ebben a repóban van egy statikus, egyfájlos biliárd pontszámláló (`index.html`, vanilla JS, GitHub Pages-en fut, build nélkül). Nyolcas golyós (8-ball) játékra készült: az első elrakott golyó dönti el a teli/csíkos csoportot, a 8-as csak a saját golyók után mehet le, a korai 8-as vesztés. Az állapot egy `S` objektumban van (`S.balls` = golyószám → játékos index, `S.groups`, `S.active`), localStorage-ben mentve, `snap()` + `commit()` mintával és undo-val.
>
> A feladat: kamerás golyókövetés hozzáadása a `camera-plan.md` feladatlistája alapján, mérföldkövenként haladva. Fontos keretek:
> - Maradjon statikus, build nélküli, GitHub Pages-en futtatható. Külső függvénytár CDN-ről jöhet (OpenCV.js).
> - A kamera csak segít, a kézi vezérlés mindig működjön. Minden automatikus eseményt az app jelezzen ki, és egy érintéssel vissza lehessen vonni.
> - A telefon állványon, felülről nézi az asztalt. Nem kell folyamatos, valós idejű golyókövetés: elég összevetni a nyugalmi állapotot ütés előtt és után.
> - Haladj mérföldkövenként, és mindegyik végén legyen kipróbálható állapot. Az M1 előtt kérdezz rá a nyitott kérdésekre (lásd lent).
> - Teszteléshez építs be felvett videóból visszajátszást, hogy ne kelljen minden próbához asztal.
>
> Kezdd a nyitott kérdésekkel, utána az M0-val.

## Architektúra röviden

- **Új fájl:** `camera.js` (és ha kell, `cv-worker.js`). Az `index.html` egy „Kamera” gombbal kapcsolja be, külön teljes képernyős nézetben.
- **OpenCV.js** CDN-ről, lustán betöltve (~8–10 MB, csak a kamera bekapcsolásakor töltődjön be). Később Web Workerbe költözhet.
- **Feldolgozás:** 640 px széles képkockák, 5–10 fps. Ennyi bőven elég, mert csak a nyugalmi állapotok számítanak.
- **Kimenet:** események az app felé (`onPot({cls, number?, pocket})`, `onScratch()`, `onShotEnd({pottedOwn})`). Ezeket a meglévő állapotlogika fogadja `snap()`/`commit()`-tal, így az undo automatikusan működik rájuk.

## Feladatlista

### M0 – Kamera és tesztkörnyezet
- [x] `getUserMedia` hátsó kamerával (`facingMode: 'environment'`), élőkép a kamera nézetben. A Pages HTTPS-e ehhez elég.
- [x] Wake lock a kameranézetben is.
- [x] Felvétel gomb (`MediaRecorder` → .webm letöltés), hogy valódi asztalról legyen tesztanyag.
- [x] Videófájl betöltése élőkép helyett (`<input type=file>` → `<video>`). Ugyanaz a pipeline fut rajta, mint a kamerán.
- [x] Debug overlay kapcsoló: a canvasra rajzolt detekciók, maszk, állapotgép állapota.

### M1 – Asztal kalibrálása
- [x] A felhasználó rábök az asztal 4 belső sarkára (a mandinák belső élére). Ebből `getPerspectiveTransform` → `warpPerspective` felülnézeti téglalapra (2:1, pl. 800×400).
- [x] A 6 lyuk pozíciója a téglalapból adódik (4 sarok + 2 hosszanti oldalközép).
- [x] Posztószín mintázása a középről (HSV átlag és szórás), ebből posztómaszk.
- [x] Várható golyósugár pixelben: golyó 57,2 mm, és az asztal belső mérete beállítható (alapból 8 láb: 2235×1118 mm, mert ezen játszunk; beállítható).
- [x] A kalibráció mentése localStorage-be, „Újrakalibrálás” gomb.

**M1 megvalósítás (`calib.js`):** a kalibráció a kimerevített képen történik, nagyítóval. A pontok a kép körüli 25%-os sávba is kerülhetnek, ha a sarok kilóg. A sorrend körbejárás szerint rendeződik, a hosszú oldalt az összetartó élpárból tippeli, a „Forgat” gomb vált. A felülnézet 800 px széles, a képarány az asztalméretből jön. Lyukak indexe: 0,2,3,5 sarok, 1,4 középső; átlósan szemközti: `BillCamera.geo.oppositePocket(i)` (0↔3, 2↔5, 1↔4). A posztóminta HSV medián + MAD, a kalibráció forrásonként mentődik (élő kamera / adott fájl). Képkockánként, ha van OpenCV: `BillCamera.table` = `{top, hsv, feltMask, Hm, Hinv, pockets, ballR, …}`.

**Tanulságok az első felvételekből (2026-12-19):**
- Csak állványról készült felvétel használható. Kézből a kép mozog, és a kalibráció érvénytelen.
- A rövid oldal felőli, álló képen a közeli sarkok kilógnak a képből, de a homográfia így is működik. Ha lehet, a telefon legyen magasabban és hátrébb.
- Ferde nézetben a golyók a felülnézetben **elnyúlnak** a kamerától távolodó irányba, mert a homográfia csak az asztal síkjára pontos, a gömb teteje a sík fölött van. Az M2-nek ezt kezelnie kell: vagy az eredeti képen detektál, és csak a golyó talppontját vetíti át, vagy ellipszisre és a rövid tengelyre szűr.
- A középső lyukak a felülnézetben kb. 30 px-re vannak a várt helytől (pontatlan sarkok és a széles látószögű objektív torzítása). A lyukhoz rendelésnél bőséges tűrés kell.
- A MediaRecorderes WebM-nek nincs hossza (Infinity); a camera.js ezt kerülőúttal javítja.

### M2 – Golyódetektálás
- [ ] A warpolt képen: nem-posztó maszk → morfológia → kontúrok, szűrés a várható sugár ±30%-ára. Alternatívaként vagy kiegészítésként `HoughCircles` a várható sugárra hangolva.
- [ ] Összeérő golyók szétválasztása (distance transform + watershed, vagy Hough).
- [ ] Kimenet: `[{x, y, r}]` a felülnézeti koordinátákban.
- [ ] Overlay: körök a detektált golyókra.

### M3 – Golyó osztályozása
- [ ] Golyónként kör alakú ROI (a sugár ~80%-a, hogy a posztó ne zavarjon), HSV-ben.
- [ ] Jellemzők: fehér pixelek aránya (alacsony telítettség, magas érték), sötét arány, a nem fehér részek domináns árnyalata.
- [ ] Szabály alapú első kör:
  - fehér arány > ~0,8 → **dákógolyó**
  - sötét arány > ~0,6 → **8-as**
  - fehér arány ~0,25–0,6 → **csíkos**
  - különben → **teli**
- [ ] Szám szerinti azonosítás (opcionális, csak ha a teli/csíkos már stabil): árnyalat alapján 7 színosztály. Kalibrációs lépés, ahol a felhasználó egyszer felcímkézi a kirakott golyókat, utána kNN a jellemzőkön.
- [ ] Ismert gond: tükröződő lámpafény (csúcsfény) a golyókon. A nagyon világos, telítetlen foltokat ki kell vágni a fehérarány-számolás előtt, különben a teli golyók csíkosnak látszanak.

### M4 – Ütésdetektálás (állapotgép)
- [ ] Mozgásenergia: két egymást követő szürkeárnyalatos kocka különbsége a posztómaszkon belül.
- [ ] Állapotok: `IDLE → MOVING → SETTLING → IDLE`. Ütés kezdete, ha az energia egy küszöb fölé megy. Ütés vége, ha ~1 másodpercig a küszöb alatt marad.
- [ ] A dákó és a játékos keze is mozgás: az ütés vége csak akkor érvényes, ha a nyugalmi kép golyói stabilak, azaz 2–3 egymás utáni kockán ugyanazok a detekciók.
- [ ] Minden IDLE állapotban a golyókészlet snapshotja (`before`). Ütés után az új snapshot (`after`).

### M5 – Különbségképzés és események
- [ ] Golyók párosítása `before` és `after` között osztályon belül. A golyók elmozdulnak, ezért pozíció szerinti párosítás nem megbízható. Darabszám-különbség osztályonként (teli, csíkos, 8-as, dákó), és ha van, számazonosítás.
- [ ] Ami eltűnt, az lement. Melyik lyukba: a `before` pozícióhoz legközelebbi lyuk. Ez pontatlan, javítás: az ütés alatt is fusson könnyű követés, és az utolsó látott pozíció számít.
- [ ] Dákógolyó eltűnt → `onScratch()`.
- [ ] Események az app felé. A meglévő logika döntse el, ki következik: ha a soron lévő játékos saját golyót rakott el, marad, különben csere.
- [ ] Toast minden automatikus eseményről („Csíkos lement – Máté” · Visszavon). Bizonytalan felismerésnél kérdezzen („Teli vagy csíkos?”).
- [ ] Az app állapotmodellje jelenleg golyószámot vár. Ha nincs számazonosítás, kell egy osztályszintű út: az adott osztály első, még le nem ment golyóját jelölje meg.

### M6 – Robusztusság és UX
- [ ] Egy tesztkészlet felvett videókból, várt eseménysorral. Egy `test.html`, ami lefuttatja a pipeline-t, és kiírja az eltéréseket.
- [ ] Fényviszony-változásnál (valaki az asztal fölé hajol) ne legyen hamis „lement”. Ha a `after` snapshotban hirtelen sok golyó hiányzik, az takarás, nem ütés: várjon tovább.
- [ ] Teljesítmény: ha lassú, a feldolgozás menjen Web Workerbe (`OffscreenCanvas` vagy `ImageData` átadása).
- [ ] Akku: a kameranézet tudjon „takarékos” módban futni (2–3 fps IDLE-ben, 10 fps MOVING-ban).

## Döntések (2026-12-19)

1. **8-as lyuk:** az utolsó saját golyó lyukával **átlósan szemközti** lyuk. Ha a kamera tudja, hová ment az utolsó saját golyó (M5), az app magától eldönti; ha nem, marad a mostani rákérdezés.
2. **Asztal:** 8 láb, alapértelmezés 2235×1118 mm belső méret, beállításban átírható.
3. **Rögzítés:** a telefon ferdén, oldalról látja az asztalt. Az M1 perspektíva-korrekciója ezt kezeli, de a távoli golyók kisebbek, ezért az M3 küszöbeit valódi felvételen kell hangolni, és a bizonytalan esetekre a „Teli vagy csíkos?” kérdés fontosabb lesz.
4. **Felismerés szintje:** elég a teli/csíkos/8-as/dákó osztály. A számazonosítás kimarad, az M5 osztályszintű útja lesz az alap.

## Nyitott kérdések (az M1 előtt tisztázni) – megválaszolva, lásd fent

1. **A 8-as lyuk szabálya.** Pontosan melyik az „ellenkező” lyuk: a saját utolsó golyóddal szemközti (a hosszanti tengelyre tükrözve), átlósan szemközti, vagy bemondott lyuk? Ettől függ, hogy az app el tudja-e dönteni magától, hogy a 8-as jó helyre ment-e.
2. **Asztalméret.** 7, 8 vagy 9 láb? (Csak a sugárbecsléshez kell, beállításként is megoldható.)
3. **Rögzítés.** Hova kerül a telefon? Kell egy állvány vagy lámpára csíptethető tartó, ami az egész asztalt látja. Ha csak ferdén látja, az M1 akkor is működik, de a távolabbi golyók kicsik lesznek, és az M3 romlik.
4. **Elég-e a teli/csíkos szint?** A pontozáshoz és a győzelem eldöntéséhez elég. A golyószám szerinti azonosítás csak a szép rácskijelzéshez kell, és az a legtörékenyebb rész.

## Szándékosan kimarad

- **Két telefon közötti szinkron** (PeerJS vagy Firebase): külön feladat.
- **Szabálytalanságok a scratch-en túl:** rossz golyót érint először, egyik golyó sem ér mandinát. Ehhez folyamatos ütközéskövetés kellene, ez nem ennek a körnek a része.
