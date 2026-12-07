# 恢复相册归属（Apple Photos → Google Photos）

**用途**：Mac 上的照片备份到 Google 相册后，相册（album）归属不会跟着过去 —— 照片进了时间线，但「它属于哪个行程/主题相册」这个信息丢了。本流程把 Apple Photos 的相册结构**镜像**回 Google 相册：同名相册不存在就新建，然后把照片补进去。

**纯增量**：只建相册 + 加照片，不归档、不动时间线、不删任何东西。可重复执行（已在相册里的照片会被跳过，`ensureAlbumAndAddKeys` 按标题复用而非重复建册）。

## 三步流程

```bash
REPO=~/Repositories/gphotos-cli
DATA=${GP_DATA_DIR:-~/.cache/gphotos/realign}
mkdir -p "$DATA"

# 1) Apple 侧快照（只读 sqlite，不需要自动化权限）
python3 $REPO/tools/realign/export_apple_albums.py -o "$DATA/apple_albums.json"

# 2) Google 侧全库清单（主时间线 + 归档，含元数据/相册归属）
cd "$DATA" && ego-browser nodejs < $REPO/tools/realign/google_library.mjs > google_library.log 2>&1
#    长跑（8~10 分钟）请用 terminal background + 日志重定向；stdout 是缓冲的，跑完才落盘

# 3) 算差异 -> 执行
python3 $REPO/tools/realign/build_plan.py -d "$DATA"
cd "$DATA" && ego-browser nodejs < $REPO/tools/realign/apply_plan.mjs > apply_plan.log 2>&1
```

环境变量：`GP_REPO`（仓库根，默认 `~/Repositories/gphotos-cli`）、`GP_DATA_DIR`（数据目录）、`GP_ONLY`（只跑名字含某子串的相册，`|` 分隔多个）、`GP_LIMIT`（只跑前 N 个）。

## 数据源与匹配规则

Apple 库：`~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`，只读 URI `file:...?immutable=1`。

- 用户相册 = `ZGENERICALBUM` 且 `ZKIND = 2`（**年份文件夹是 ZKIND = 4000，别混进来**），排除 `ZTRASHEDSTATE != 0`。
- 成员关系表 `Z_34ASSETS(Z_34ALBUMS → ZGENERICALBUM.Z_PK, Z_3ASSETS → ZASSET.Z_PK)`。
- 文件名 `ZADDITIONALASSETATTRIBUTES.ZORIGINALFILENAME`（没有时退回 `ZASSET.ZFILENAME`）。
- 拍摄时间 `ZASSET.ZDATECREATED` 是 Core Data 秒（2001-01-01 起），毫秒 = `(v + 978307200) * 1000`。
- GPS `ZASSET.ZLATITUDE / ZLONGITUDE`。

匹配（**两条一起用，只按文件名会误配**）：

```
文件名相同（upper/trim） 且 ( |google.ts − apple.ts| ≤ 48h  或  GPS 距离 ≤ 800m )
```

原因：iPhone 计数器 `IMG_xxxx` 跨年会复用，同名不同图很常见 —— 实测 `IMG_9560.HEIC` 在 Apple 是 2024-10-06 南京，Google 侧同名文件是 2026-02-18 浙江。同名多候选时取时间差最小的那个。

## Google 侧 RPC

- `listLibraryItems(page, { archived })`（lcxiM 分页）—— 主时间线 8.8k 量级，**比滚动 feed 全得多**（feed 滚到底只有 ~3k）。归档要单独列一次。
- `metaAll(page, keys, { chunkSize: 8, concurrency: 8 })`（fDcn4b）—— 返回 `name / ts / tzOffsetMs / lat / lng / albums[]`。
- `ensureAlbumAndAddKeys(page, title, keys, { batchSize: 100 })` —— `listAlbums`(Z5xsfc) 按标题找，找到就加（同名取 count 最大的那个），找不到就 `createAlbumWithItems`(E1Cajb)。**不要自己写「先建册再点界面」**。
- 复核：对每个相册抽 ≤20 个 key 跑 `metaAll`，看 `albums` 是否含该标题；≥95% 记 `ok`。

## 命名映射

Apple 的「实验室」映射到 Google 现有的主题相册「📌 实验室」（`TITLE_MAP` 在 `apply_plan.mjs` 里），否则会多出一个重名相册。主题相册（📌自拍/📌吃饭/…）同理按需加。

## 实测（2026-12-07）

- Apple 侧 121 个相册、9,418 条归属；Google 侧全库 9,048 张有元数据（主 8,849 + 归档 199，仅 1 张取元数据失败）。
- 计划 107 个相册 / 5,796 张；执行后 107/107 `ok`，抽查 36/36 命中，Google 相册总数 42 → 142。
- 3 个 Apple 相册在 Google 完全无匹配照片（`大众点评`、`百度网盘`、`王璠璘的幼儿园时光`）—— 这些照片没备份到 Google，只能从 Mac 补传。

## 坑

1. `ego-browser nodejs` 只接受**一个** source 参数，传脚本路径会报 `Invalid regular expression flags`；必须 `ego-browser nodejs < script.mjs`。stdin 模式下 `import.meta.url` 是 `//[eval2]`，导入模块**必须写绝对路径**（本仓库的工具用 `GP_REPO` 拼）。
2. `loadFeed` / `ensurePhotosPage` 偶发 `page.goto timed out after 60000ms waiting for domcontentloaded`。绕过：`page.goto(url, { waitUntil: "commit" })` 然后轮询 `window.WIZ_global_data` 的 `SNlM0e && FdrFJe && cfb2h` 就绪。
3. 长任务不要跑在 5 分钟上限的沙箱里（会被杀并留下持锁孤儿进程）；用 background + 日志。
4. 偶发瞬时失败：进程 `RC=8` 且日志全空 —— 直接重跑。
5. 建出来的相册可能有重复标题（历史上手工建过、或旧 DOM 流程掉字）。重跑前先 `listAlbums` 看一眼；清理用 `tools/realign/merge_duplicates.mjs`：把多余同名相册的照片并入 count 最大的那个（逐张复核已入册才动手），再 `deleteAlbumRpc` 删掉多余容器（只删容器，照片留在库里）。纯重复创建的相册合并后 count 不变，属正常。
6. 中文标题别走键盘输入（会掉字，产生 `山-`、`利-2018.07.29` 这类烂名字）；RPC 建册直接传 title 没有这个问题。
