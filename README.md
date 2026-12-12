# ITrainRoute · 京沪高铁

用 RailGo 时刻表模拟北京南和上海虹桥之间的列车。运行位置由计划到发时间与京沪线路折线推算。

## 本地启动

```powershell
npm install
npm run dev
```

打开终端给出的地址，首页默认进入全国铁路。点击右上角的「京沪高铁」可进入原有的 `JingHuHighTrain.html` 入口。现代前端位于 `WebContent/route-app/`，旧 Java/Struts 源码及 WAR 归档保留在仓库中。新版通过 Vite 启动。

页面按设备时钟换算北京时间（UTC+8），总览列出已经发车、尚未到终点的车次，也包含按时刻表停站的车次。在搜索框输入沿线车站，查看未来 90 分钟的计划到站，点击车次直接跟车。跟车卡片显示模拟速度，按计划时间出发、到站及停站。

站间速度用平滑加速、巡航和减速曲线拟合公布的到发时间。它用于时刻表模拟，底图由 OpenFreeMap 提供，浏览器需支持 WebGL 2。

## 数据

- 时刻表来自 [RailGo](https://api.railgo.dev/)，用于非商业展示。页面直接调用双向站到站接口，按计划开行日选车，使用数据源返回的车次号。
- 首次打开页面时获取北京时间当天、前一天及之后七天的时刻表，成功后在当前浏览器缓存一周。缓存过期后，页面打开时自动刷新。缺少当天数据时页面会提示。
- [京沪高铁轨道](https://www.openstreetmap.org/relation/356778)由 OpenStreetMap 贡献者维护，派生线路数据按 [ODbL 1.0](https://www.openstreetmap.org/copyright) 提供。更新后的模拟使用两股独立轨道，按 OSM 单向标记的整体走向分配。站点位置与轨道几何已对齐，未逐车核验站台或临时换线。
- 用 Python 3.10+ 和 Pillow 可重新生成线路。运行 `python tools/build-jinghu-profile.py --cache PATH`，脚本会获取 OSM 线路关系和沿线所需地形瓦片，并生成 `WebContent/route-app/jinghu-track-profile.json`。
- 生产构建使用 `npm run build`，结果输出到 `dist/`。

## 全国铁路

全国地图按北京时间和 GTFS 时刻表模拟已发车、尚未到达终点的车次，列车途中停站时保持在站内。点击地图上的列车点，会展开并高亮全程线路，在地图上标注经停车站。车站查询列出未来 90 分钟的计划到达，点击车次可查看停站时刻并跟车。

浅蓝色客运铁路、高亮线路和列车共用同一组轨道坐标。导入时按 GTFS 线路点序号排序，共用区段只存一次，往返车次按各自的方向行驶。默认利用项目中的京沪双线数据校正附近走向一致的线路。模拟位置受线路数据精度影响，不能用来判断实际车次所在的股道或站台。

相邻线路点相距超过 25 公里时，地图以虚线标出该段，列车进入后暂停定位，驶出后恢复。整趟车缺少可用线路、停站顺序无法匹配或站间里程明显异常时，仍可查看时刻表，地图仅显示站间虚线。

全国模式使用本地导入的[中国铁路 GTFS 发布包](https://github.com/wensimehrp/chinese-railway-gtfs/releases)，数据按 CC BY 4.0 发布。下载其中的 `output_gtfs.zip`，在仓库根目录导入。新版快照也用同一条命令。页面会显示快照版本及开行日覆盖状态。

```powershell
.\tools\Import-NationalGtfs.ps1 -Archive C:\Downloads\output_gtfs.zip
npm run dev
```

导入输出位于 `WebContent/public/national/`，由 Git 忽略。构建会复制已导入的快照。全国模式以该快照为准，京沪模式继续使用 RailGo。旧版快照可直接打开，重新导入后可使用精细轨道校正和新的共享线路文件 `routes.json`。运行 `npm test` 可离线检查运动和轨道匹配。

### 可选的全国轨道校正

可从 [Open CR Map Data](https://crmapdata.lihugang.top/) 获取 `railway-china.osm.pbf`，用 Python 和 osmium 提取铁路。PowerShell 导入脚本会自动使用本机的 `build/national-rails.jsonl`，也可用 `-Rails` 指定其他提取文件。导入时按距离和方向匹配附近铁路，保留 GTFS 的线路顺序和分岔关系。轨道数据来自 [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，派生轨道数据按 ODbL 1.0 提供。

```powershell
python -m pip install osmium
python tools/extract-national-rails.py C:\Downloads\railway-china.osm.pbf build/national-rails.jsonl
.\tools\Import-NationalGtfs.ps1 -Archive C:\Downloads\output_gtfs.zip
```

## 历史桥隧资料

以下为早期地形演示的资料核验记录，当前 2D 界面不使用高程模型。

| 区段 | 查到的公开资料 | 模拟采用的数据 |
| --- | --- | --- |
| 大胜关长江大桥（铁路桥） | 设计作者论文给出主跨竖曲线半径 **35,000 m**，施工图目录公开说明给出北侧两联钢桁梁纵坡 **5.9‰**。桥梁监测论文提供结构布置及相对位移。 [设计论文](https://doi.org/10.2749/101686610792016907) · [公开设计说明](https://cndao.com/productdetails.aspx?productID=82789) · [监测论文](https://www.mdpi.com/2072-4292/10/11/1714) | 继续采用通航净空约束下的估算轨面。公开的结构尺寸和监测位移无法确定京沪双线的绝对轨面。尚缺带高程基准和里程的轨顶控制点，以及可定位到地图的竖曲线起止点。 |
| 西渴马一号隧道 | 公开论文图 4 与图 5 给出洞口缓冲结构和测点横断面，施工方公告给出隧道长 **2,812 m**。 [兰州交通大学学报](https://journal.lzjtu.edu.cn/cn/article/pdf/preview/10.3969/j.issn.2096-9066.2024.03.009.pdf#page=3) · [施工方贯通消息](https://www.chinanews.com/cj/cj-cyzh/news/2009/11-02/1942741.shtml) | 两端轨面和洞内纵坡继续估算。 |
| 西渴马二号隧道 | 施工方论文第 1 节给出设计里程 **DK423+395 至 DK424+373**，全长 **978 m**，沿里程增加方向下坡 **3‰**。 [《四川水力发电》施工论文](https://m.fx361.com/news/2011/0911/21443644.html) | 两方向轨道采用这一相对坡度。模型用紧邻一号隧道南口、长度约 996–997 m 的两股 OSM 轨道定位二号隧道，几何累计距离与图纸里程独立。纵断面以原估算洞口高程的均值为基准，洞口平滑衔接，绝对轨面仍标为估算。 |
