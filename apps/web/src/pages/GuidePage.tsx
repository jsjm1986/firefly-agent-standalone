/**
 * 使用说明频道（/guide）——面向普通企业用户的通俗手册。
 * 写作纪律：零技术黑话，全部用做生意的大白话；围绕「你要干什么」组织，
 * 而非围绕系统架构。纯静态阅读面，开业前即可读。样式在 styles/guide.css。
 */
import { useEffect, useRef, useState } from 'react';
import { ShieldCheck, Calculator, HandMetal } from 'lucide-react';
import '../styles/guide.css';

const SECTIONS = [
  ['overview', '一分钟看懂'],
  ['setup', '开张前的准备'],
  ['brain', '日常怎么用'],
  ['pipeline', '做一单生意的全过程'],
  ['money', '几件关于钱的要紧事'],
  ['channels', '各个页面是干什么的'],
  ['faq', '常见问题'],
] as const;

function Rule({ icon, color, title, children }: { icon: React.ReactNode; color: string; title: string; children: React.ReactNode }) {
  return (
    <div className="gd-rule">
      <span className="gd-rule-icon" style={{ background: color }}>
        {icon}
      </span>
      <div className="gd-rule-body">
        <strong>{title}</strong>
        <p>{children}</p>
      </div>
    </div>
  );
}

function Note({ kind, title, children }: { kind: 'warning' | 'error' | 'info' | 'success'; title?: string; children: React.ReactNode }) {
  return (
    <div className={`gd-note gd-note-${kind}`}>
      {title ? <span className="gd-note-title">{title}</span> : null}
      {typeof children === 'string' ? <p>{children}</p> : children}
    </div>
  );
}

function Say({ children }: { children: React.ReactNode }) {
  return (
    <div className="gd-say">
      <strong>你可以这样说：</strong>
      {children}
    </div>
  );
}

export default function GuidePage() {
  const [active, setActive] = useState<string>('overview');
  const articleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const heads = articleRef.current?.querySelectorAll('h2[id]');
    if (!heads?.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActive(entry.target.id);
        }
      },
      { rootMargin: '-15% 0px -70% 0px' },
    );
    heads.forEach((h) => observer.observe(h));
    return () => observer.disconnect();
  }, []);

  const jump = (id: string) => (event: React.MouseEvent) => {
    event.preventDefault();
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    history.replaceState(null, '', '#' + id);
  };

  return (
    <div className="gd-shell">
      <div className="gd-layout">
        <nav className="gd-toc" aria-label="使用说明章节">
          <span className="gd-toc-label">使用说明</span>
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={'#' + id} className={active === id ? 'is-active' : ''} onClick={jump(id)}>
              {label}
            </a>
          ))}
        </nav>

        <article className="gd-article" ref={articleRef}>
          <header>
            <h1>萤火使用说明</h1>
            <p>
              这份说明书是写给开工厂、做外贸的老板和业务员的，不讲技术，只讲怎么用。 看完你就知道：怎么让这个 AI
              助手帮你找客户、报价、出单证、盯收款——以及哪些地方需要你亲自点头。
            </p>
          </header>

          {/* ==================== 一分钟看懂 ==================== */}
          <h2 id="overview">一分钟看懂</h2>
          <p className="gd-lead">
            萤火是一个帮你做外贸的 AI 助手。<strong>你动口，它跑腿</strong>——找客户、写开发信、算报价、
            开发票装箱单、盯收款，这些杂活它都干。但有三件事它绝不自作主张，这就是你跟它合伙做生意的规矩：
          </p>

          <Rule icon={<ShieldCheck />} color="var(--success)" title="一、它不瞎编">
            给客户写邮件，不知道你们厂长姓什么就绝不乱写称呼；你厂里能做多精的活儿，
            没经过你确认它不敢拿去跟客户承诺。客户说的话，是转述的它就标明「还没看到原信」。
            你可以放心让它代笔，因为它宁可把话写得保守，也不会替你把牛皮吹出去。
          </Rule>
          <Rule icon={<Calculator />} color="var(--accent)" title="二、它不乱算钱">
            报价不是 AI 拍脑袋估的，是系统用统一的算法算的，一分不差。你点「批准」前看到的价钱，跟正式报价单上的价钱一模一样。
            低于你定的最低卖价的单子，系统自动拦下——谁来说情都没用。
          </Rule>
          <Rule icon={<HandMetal />} color="var(--warning)" title="三、大事都要你点头">
            报价、发信、记收款、开发票——凡是跟客户有关、跟钱有关的动作， 它都会先跳出来一张卡片请你批准，你点了「批准」才算数。
            你点「拒绝」它就改，不会背着你偷偷再做一次。
          </Rule>

          <p>
            简单说：<strong>它是个手脚麻利但守规矩的伙计</strong>——活干得飞快，但每一笔落账前都会把单子递到你面前。
          </p>

          {/* ==================== 开张前的准备 ==================== */}
          <h2 id="setup">开张前的准备</h2>
          <p className="gd-lead">
            就像新伙计上岗前要先认识厂里的产品、客户、价钱一样，这个助手也要你先喂给它几样东西。 下面这些一次弄好，以后长期省心。
          </p>

          <ol className="gd-steps">
            <li>
              <strong>上传公司资料，让它认识你厂里的本事</strong>
              <p>
                在「AI 外贸大脑」对话里，把公司介绍、产品目录、资质证书（比如检测报告、体系认证）拍照或截图传上去。
                它会自己整理出一份「企业画像」：你厂能做什么产品、精度多高、产能多大。
              </p>
              <p>
                整理出来的每条本事都要你过目确认。<strong>它能拿出去跟客户说的，只有你确认过的</strong>——
                没确认的它不敢乱讲。积压多了不用一条条点——跟它说一声「批量确认企业事实」，它会把有资料依据的一次理清给你批。
              </p>
            </li>
            <li>
              <strong>登记收款银行账号</strong>
              <p>
                直接跟它说「登记收款账户」，把开户行、账号、SWIFT 码（问银行要）、户名报给它。
                以后每一张发票都会自动带上收款信息，不用你一遍遍抄。
              </p>
              <div className="gd-note gd-note-error" style={{ margin: '10px 0 0' }}>
                <p>
                  <strong>注意：</strong>这一步省不掉。没登记银行账号，系统不让你开形式发票和商业发票——
                  发票上没有收款账户，客户拿着也没法打款，开出去就是废纸。
                </p>
              </div>
            </li>
            <li>
              <strong>录入产品价格（两个数，别填串）</strong>
              <p>在「报价与外贸单证」页面给每个产品填两个价：</p>
              <ul>
                <li>
                  <strong>成本价</strong>——不算利润的成本，系统拿它算售价
                </li>
                <li>
                  <strong>最低卖价</strong>——低于这个价宁可不做。这条线一旦设了，系统自动帮你守，谁都不能临时降价冲单
                </li>
              </ul>
              <p>
                顺手把包装数据也填了：<strong>一箱装几件、每箱毛重净重多少</strong>。
                别小看这个——将来开装箱单全靠它，不填的话每次发货前都得临时翻箱倒柜找数据。
              </p>
            </li>
            <li>
              <strong>（可选）绑定你的企业邮箱</strong>
              <p>
                绑了邮箱，客户来信自动进来，它拟的稿子也能直接从你的邮箱发出去。
                不绑也能用：稿子复制到你自己的邮箱发，发完告诉它一声「已发出」，一样记账。
              </p>
            </li>
          </ol>

          <Note kind="success" title="怎么算准备好了？">
            <p>跟它说一句「给我报个价试试」。如果报价卡片顺利跳出来、金额算得清清楚楚、没有红色警告， 说明地基打好了，可以正式开工。</p>
          </Note>

          {/* ==================== 日常怎么用 ==================== */}
          <h2 id="brain">日常怎么用</h2>
          <p className="gd-lead">
            用法就一条：<strong>像吩咐伙计一样跟它说话</strong>。不用学任何格式，说人话就行。
            但说话有说话的技巧，审批有审批的门道，这里把最要紧的讲清楚。
          </p>

          <h3>怎么说话它最得力</h3>
          <p>
            记住一句话：<strong>关键数字和单号说全</strong>。对比一下就明白：
          </p>
          <ul>
            <li>❌「定金到了」——它没法记账：多少钱？哪个客户？哪张水单？</li>
            <li>✅「LTK 的定金 6219.51 美元到账了，水单号 TT202612240088」——钱数、客户、单据号全有，直接入账</li>
          </ul>
          <Say>「首批 1000 件今天从宁波港装船了，提单号 NGB-HAM-260120-A，预计 2 月中到汉堡。 帮我登记出运，发票和装箱单一起开了。」</Say>
          <p>
            一句话里把事、数量、日期、单号说全，它一口气全给你办妥。 不确定的事就直说不确定——「客户大概要 2000 件，还没书面确认」，
            它会老老实实标注「待确认」，这比拍胸脯靠谱得多。
          </p>

          <h3>跳出来的「批准」卡片怎么看</h3>
          <p>跟钱和客户有关的事，它会先弹一张卡片等你批。批之前看三个地方：</p>
          <ul>
            <li>
              <strong>看金额</strong>——报价单上每件多少钱、总共多少钱，开出门前再核对一遍。
              你批准的是什么数，客户看到的就是什么数，一分不差。
            </li>
            <li>
              <strong>看红字黄字警告</strong>——卡片上有警告行，说明这笔要么过不了系统的关、要么有风险。 有警告就别批了，点拒绝让它改好再来。
            </li>
            <li>
              <strong>抽查关键信息</strong>——客户名、订单号、日期、数量，扫一眼有没有张冠李戴。
            </li>
          </ul>

          <h3>点「拒绝」有用吗？——非常有用</h3>
          <p>
            拒绝不是跟它对着干，是教它。它收到拒绝会老实告诉你「这件事没办成」， 然后给你改正的办法，绝不缠着你重复提交。
            看到不对的就大胆拒，然后说一句你要的结果就行：
          </p>
          <Say>「我要订单上的实收变成 6219.51，别往备注里写，要正式记账。」</Say>

          <Note kind="info" title="它说「执行失败」的时候">
            <p>
              有时它会报告「没办成」，外加一条具体原因（比如「装箱单缺件数」「日期不能填未来」）。
              这不是出故障，是系统的规矩在拦它——宁可直说办不到，也不假装办成了糊弄你。 你按提示把缺的东西补上，让它重来就是。
            </p>
          </Note>

          {/* ==================== 做一单生意的全过程 ==================== */}
          <h2 id="pipeline">做一单生意的全过程</h2>
          <p className="gd-lead">
            这章带你从头到尾走一遍：怎么找到客户，怎么报价，怎么收钱，怎么发货，怎么把一单生意圆圆满满做完。
            每一步写清楚三件事——你说什么、它做什么、你要留心什么。
          </p>

          <h3>第一步：找客户</h3>
          <p>
            跟它说你要找什么样的客户就行，比如「帮我找德国做线性传动的买家」。
            它会按国家、行业、公司规模帮你筛出一批候选，谁合适谁不合适、为什么不合适，都给你交代清楚。
            你看中的，点一下放进客户池，就算建档了。
          </p>

          <h3>第二步：发开发信</h3>
          <p>
            说「给 LTK 起草一封开发信」。它会根据你厂里的本事和对方的行情写一封地道的外语信，附中文对照给你看。 有个细节你放心：
            <strong>不知道对方联系人姓名，它绝不瞎编</strong>，会用正规的泛称开头， 等对方回信自报家门后才称呼姓名。
          </p>
          <p>信写好了你过目。发了之后告诉它一声，它记一笔——以后这封信用作什么、对方回没回，都有据可查。</p>

          <h3>第三步：客户来询价</h3>
          <p>
            客户回信问价，它会帮你核对来信、列出还缺的信息（规格、数量、交期），拟的回信先把这些问清楚。
            规格没定死的报价是给自己挖坑，所以它一般不急着出价。但它是 AI 不是神——
            <strong>规格对不对、能不能接， 报价卡弹出来时你亲自扫一眼再批</strong>，这一关永远在你身上。
          </p>

          <h3>第四步：报价</h3>
          <p>
            图纸规格齐了，说「给 LTK 报价」。报价卡片弹出来，上面每一笔都列得清清楚楚：
            什么产品、多少件、单价多少、总共多少、什么付款方式、多久交货。
            <strong>你批之前看到的总数，就是正式报价单上的总数。</strong>
          </p>
          <p>卡片上可能出现两种提醒，都是为你好：</p>
          <ul>
            <li>
              <strong>「跌破最低卖价」</strong>——这单算下来比你定的底线还低，系统直接不给过。
              三条路：少赚点可以但不能破底线（调毛利率）、回去核成本是不是算错了、或者干脆放弃这单。
            </li>
            <li>
              <strong>「能力没把握」的黄字提醒</strong>——图纸上的精度要求（比如±0.02mm），你厂里的画像记录里没有把握证据。
              它不是不让你接，是问你一句：<strong>这活儿咱到底能不能干？你确认能，再放行。</strong>
            </li>
          </ul>

          <h3>第五步：客户下单，登记订单</h3>
          <p>
            客户的 PO（采购订单）来了，说「登记订单 PO-LTK-2026-0847」。 它会把订单跟之前报价的版本对上号——价钱、规格都锚死，后面不会走样。
            收定金的期限它会帮你盯，没设上它会提醒你补。
          </p>

          <h3>第六步：开形式发票（PI），收定金</h3>
          <p>说「开形式发票」，PI 自动带好你的收款账户，定金按付款条款算得分毫不差（比如总额的三成）。 客户的水单来了，这样告诉它：</p>
          <Say>「定金 6219.51 美元到账，水单号 TT202612240088，12 月 24 日的。」</Say>
          <p>
            它就正规记账：订单上「实收」立刻变成 6219.51，还差多少尾款跟着变。
            <strong>验收的标准就一个：订单上的「实收」数字真的变了。</strong>
            同一个水单号重复说也不会记两遍。
          </p>

          <h3>第七步：发货登记</h3>
          <p>
            货装船了，告诉它件数、日期、提单号。分批出货就一批一批登记，系统帮你扣着数： 第一批 1000
            件发了，剩多少没发一目了然，多报一件都拦得住。 每批发出去多少货值，它也按比例给你分摊好。
          </p>
          <div className="gd-note gd-note-error" style={{ margin: '12px 0' }}>
            <p>
              <strong>一个死规矩：</strong>日期不能填将来的。货还没发不能先记账——系统只认已经发生的事实。
            </p>
          </div>

          <h3>第八步：开商业发票和装箱单</h3>
          <p>发完货紧接着两张单子：</p>
          <ul>
            <li>
              <strong>商业发票（CI）</strong>——按这批实际发的数量开：这批发了 1000 件就开 1000 件的票， 不是按整单 2000
              件开。客户拿去清关，单货必须一致。收款账户自动带好。
            </li>
            <li>
              <strong>装箱单（PL）</strong>——要四样东西：<strong>箱数（必须是纯数字）、唛头、净重、毛重</strong>。
              这就是为什么开张时劝你录好包装数据——录了它自己算得出来，不用你临时翻台账。
            </li>
          </ul>
          <p>两张单子的 PDF 都能直接下载，发客户、留底都方便。</p>

          <h3>第九步：盯尾款，收齐结平</h3>
          <p>
            货发出去了尾款没到位？说「帮我写封催款邮件」。
            它写的催收函事实一分不差：哪张提单、多少箱、定金已收到多少谢谢合作、还差多少请安排——客气但明白。
          </p>
          <p>
            尾款水单到了，跟记定金一样记账。两笔收齐，订单自动标「已收齐」——
            <strong>实收合计跟订单总额分文不差，这单生意的钱就圆满了。</strong>
          </p>
          <div className="gd-note gd-note-info" style={{ margin: '12px 0' }}>
            <p>
              <strong>生意经验：</strong>客户说「钱已经汇出」不等于银行到账了（电汇通常要一两天）。
              可以先记账并注明「待到账确认」，等银行短信到了让它改备注， 顺便让它写封收款确认函给客户——老外很吃这套，入账销案两清。
            </p>
          </div>

          <h3>第十步：收尾</h3>
          <p>
            最后一批发完，这单就算做完。它会主动提醒你几件善后：
            订单上的交货日期要不要改成尾批的实际日期、这个客户要不要升级成「成交客户」、下一批什么时候投产要不要挂个提醒。
            主意它出，拍板归你。
          </p>

          {/* ==================== 几件关于钱的要紧事 ==================== */}
          <h2 id="money">几件关于钱的要紧事</h2>
          <p className="gd-lead">系统里跟钱有关的规矩，乍看有点「不近人情」，其实条条都是护着你的。弄明白这几件，用得就顺了。</p>

          <h3>成本价和最低卖价，千万别填串</h3>
          <p>价目表上两个数字管两回事：</p>
          <div className="gd-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>数字</th>
                  <th>管什么</th>
                  <th>填错了会怎样</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <strong>成本价</strong>（不含利润）
                  </td>
                  <td>系统拿它往上加毛利算卖价</td>
                  <td>填高了报价吓跑客户，填低了亏本接单</td>
                </tr>
                <tr>
                  <td>
                    <strong>最低卖价</strong>（含利润的底线）
                  </td>
                  <td>低于这个价系统直接不给报</td>
                  <td>填高了好多单接不成，填低了底线形同虚设</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p>
            两个数的关系应该一目了然：<strong>最低卖价必须比成本价高</strong>（不然就是亏本底线）， 填反了系统当场就拦，录不进去。
          </p>

          <h3>毛利怎么算的——举例说明</h3>
          <p>
            成本 8.5 美元、毛利率 18%，卖价不是 8.5 加 18% 那么简单，而是按生意规矩算： 卖价 = 成本 ÷（1 − 毛利率）= 8.5 ÷ 0.82 ≈{' '}
            <strong>10.3659 美元</strong>（审批卡上你会看到 10.365855，六位小数，一分钱都不会四舍五入掉）。 这才是「卖出去的钱里，18%
            是利润」的正确算法。你不用记公式，系统算得一分不差—— 你只要知道：
            <strong>它算的是正经生意账，不是糊涂账。</strong>
          </p>

          <h3>嘴上说「已付款」不算数，记进账才算</h3>
          <p>
            订单上有本明白账：每笔收款对着一个水单号，每批出货对着一个提单号。 在备注里写「客户说定金已付」——系统当作没付。为什么？
            因为备注里没有金额、没有单据号、没有日期，对账对不上，欠款余额也不会变。
            <strong>记住验收标准：订单上「实收」的数字真的变了，钱才算记上了。</strong>
          </p>

          <h3>为什么有时候「不近人情」</h3>
          <ul>
            <li>没登记银行账号不开发票——发票没账户就是废纸，客户没法打款</li>
            <li>日期不许填未来——没发生的事不能先记账，不然账就乱了</li>
            <li>装箱单箱数必须纯数字——海关单证不是作文，写「20 个木箱」机器认不了</li>
            <li>破最低卖价不给报——底线是你自己定的，系统替你守到底，不能临场放水</li>
          </ul>
          <p>这些规矩一条都不能商量——正因为不能商量，你的账才永远对得上，你的承诺才永远不会超出去。</p>

          {/* ==================== 各个页面是干什么的 ==================== */}
          <h2 id="channels">各个页面是干什么的</h2>
          <p className="gd-lead">
            左边一列页面，其实就记住一句话：<strong>说话办事在「外贸大脑」，查账看档在其他页</strong>。
            大多数事你在对话里说一声就办了，其他页面是给你翻台账、看明细用的。
          </p>

          <div className="gd-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>页面</th>
                  <th>干什么用</th>
                  <th>什么时候去</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <strong>AI 外贸大脑</strong>
                  </td>
                  <td>总指挥：说话办事、批卡片的地方</td>
                  <td>每天都用，绝大多数事在这里办</td>
                </tr>
                <tr>
                  <td>
                    <strong>精准获客</strong>
                  </td>
                  <td>帮你找海外买家的地方</td>
                  <td>要开新市场、找新客户时</td>
                </tr>
                <tr>
                  <td>
                    <strong>客户池 CRM</strong>
                  </td>
                  <td>所有客户的档案柜</td>
                  <td>查某个客户的底细、跟进情况</td>
                </tr>
                <tr>
                  <td>
                    <strong>全渠道沟通中心</strong>
                  </td>
                  <td>和客户的往来信件总汇，中外文对照</td>
                  <td>查客户说过什么、复核回复草稿</td>
                </tr>
                <tr>
                  <td>
                    <strong>社媒运营</strong>
                  </td>
                  <td>Facebook/LinkedIn 发帖子引流</td>
                  <td>做品牌宣传时用</td>
                </tr>
                <tr>
                  <td>
                    <strong>报价与外贸单证</strong>
                  </td>
                  <td>报价单、发票、装箱单、合同都在这里，还有价目表</td>
                  <td>下载 PDF、查历史单据、维护价格</td>
                </tr>
                <tr>
                  <td>
                    <strong>企业画像</strong>
                  </td>
                  <td>你厂里的本事档案——它能对客户说什么，全看这里</td>
                  <td>确认新整理出来的本事、查贸易红线</td>
                </tr>
              </tbody>
            </table>
          </div>

          <p>退出登录在左侧栏最底下你的公司名旁边。万一打开了失效的旧链接，系统会自动跳回正常页面，不会卡死。</p>

          {/* ==================== 常见问题 ==================== */}
          <h2 id="faq">常见问题</h2>
          <p className="gd-lead">都是真实使用中踩出来的问答。点开看看，八成你正要问的就在里面。</p>

          <details className="gd-faq">
            <summary>为什么发票开不出来？</summary>
            <div className="gd-faq-body">
              <p>
                十有八九是没登记收款银行账号。发票上没有收款账户，客户拿着没法打款，所以系统干脆不让开。跟它说「登记收款账户」，把开户行、账号、SWIFT
                码、户名报给它，马上就能开了。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>为什么装箱单老是开失败？</summary>
            <div className="gd-faq-body">
              <p>
                装箱单要四样硬东西：箱数、唛头、净重、毛重，缺一样都不行。最常见的坑是箱数写成了「20 个木箱」这种带字的写法——必须写纯数字
                20。长远办法是在价目表里把包装数据（一箱几件、每箱多重）录好，以后它自己就全会算了。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>我不小心点错了「拒绝」怎么办？</summary>
            <div className="gd-faq-body">
              <p>
                没关系。直接跟它说「刚才点错了，重新来一遍」就行。它会把事情再办一次，你在卡片上点批准就好。拒绝只是让那一次的提交作废，不会把数据弄坏。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>它怎么老让我批东西？</summary>
            <div className="gd-faq-body">
              <p>
                跟客户和钱有关的事，每一件都要你点头——这是规矩，改不了。但内部整理类的杂事不应该烦你。如果企业画像的事实确认积压多了，跟它说一声「批量确认企业事实」一次清一批；如果还是觉得太密，跟它直说「这类小事以后别一件件问我」。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>「自动托管」是什么？要不要开？</summary>
            <div className="gd-faq-body">
              <p>
                开了托管，它会定时替你巡逻：盯哪些客户该跟进了、拟好开发信和回复草稿、把该你拍板的事归拢到一起等你批。托管有四档自治程度，默认「草稿待审」——活它备、门你把，凡事照旧要你点头，只是不用你催它干活了。再往上还有「白名单自动」「全自动」两档，信任建立起来了再考虑升；就算升到顶，贸易红线它照样自己拦。建议先用默认档跑一阵，顺手了再说。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>客户说钱已经汇出来了，我现在就记账吗？</summary>
            <div className="gd-faq-body">
              <p>
                可以记，但最好注明「待到账确认」。电汇一般要走一两天，客户汇出和你银行到账不是一回事。等银行到账短信来了，跟它说一声，它会把备注改妥，还能顺便给客户写封收款确认函。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>报价报错了能改吗？</summary>
            <div className="gd-faq-body">
              <p>
                已经批准的正式报价不能涂改——这是故意的：开出去的价不能变，客户才信你。报错了的正确做法是重新报一版新的，旧版本自动作废存档。每一版都有编号，新旧更迭清清楚楚。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>发货还没发，能先登记吗？</summary>
            <div className="gd-faq-body">
              <p>不能。系统只认已经发生的事实，日期填未来的会被直接拦下。这不是为难你——账要记真的，才对得起年底审计和客户查询。</p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>它写的邮件靠谱吗？我能直接发吗？</summary>
            <div className="gd-faq-body">
              <p>
                外语商务信它写得比大多数业务员地道，数字、单号、事实都会核对过才落笔。但毕竟署的是你的名，养成过目一遍的习惯再发。特别是金额和交期——扫一眼最稳妥。
              </p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>换了一台电脑登录，数据还在吗？</summary>
            <div className="gd-faq-body">
              <p>在。所有数据都在服务器上，跟你用哪台电脑没关系。手机浏览器也能用，就是屏幕小点。</p>
            </div>
          </details>
          <details className="gd-faq">
            <summary>厂里的商业数据安全吗？</summary>
            <div className="gd-faq-body">
              <p>每家企业的数据完全隔离，别人家的东西你看不见，你的东西别人也看不见。AI 调用的花费按量计费，后台有明细可查。</p>
            </div>
          </details>

          <Note kind="success" title="最后一句">
            <p>
              用不明白的地方，直接问它就行——「这个怎么回事」「那步该怎么做」，它比你想象的会解释。 系统里的每一条规矩，初衷都只有一个：
              <strong>让你的生意账实相符、承诺有据、睡觉踏实。</strong>
            </p>
          </Note>
        </article>
      </div>
    </div>
  );
}
