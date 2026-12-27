// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'pa_strings.dart';

// ignore_for_file: type=lint

/// The translations for Chinese (`zh`).
class PaStringsZh extends PaStrings {
  PaStringsZh([String locale = 'zh']) : super(locale);

  @override
  String get ego => '替身';

  @override
  String get rules => '替身准则';

  @override
  String get daily => '每日复盘';

  @override
  String get save => '保存';

  @override
  String get saved => '已保存';

  @override
  String get reload => '重新加载';

  @override
  String get failed => '操作失败，请重试';

  @override
  String get auto => '每日自动复盘';

  @override
  String get threshold => '连续修补告警阈值';

  @override
  String get safe => 'L1 简单任务指导伙伴闭环';

  @override
  String get observe => '仅观察提案';

  @override
  String get run => '立即复盘';

  @override
  String get archive => '复盘档案';

  @override
  String get empty => '暂无复盘记录';

  @override
  String get smell => '架构隐患';

  @override
  String get tokens => '有效 / 浪费 Token';

  @override
  String get ask => '询问';

  @override
  String get task => '派单';

  @override
  String get received => '发来消息';

  @override
  String get reply => '回复了此对话';

  @override
  String get unknown => '伙伴会话';

  @override
  String get working => '联系中';

  @override
  String get returned => '已返回';

  @override
  String get error => '联系失败';

  @override
  String get architecture => '架构重构提案';

  @override
  String get revision => '替身准则修订';

  @override
  String get invalid => '请填写五段 Cron 和正整数阈值';

  @override
  String get count => '次';
}
