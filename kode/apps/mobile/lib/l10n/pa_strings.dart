import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:intl/intl.dart' as intl;

import 'pa_strings_en.dart';
import 'pa_strings_zh.dart';

// ignore_for_file: type=lint

/// Callers can lookup localized strings with an instance of PaStrings
/// returned by `PaStrings.of(context)`.
///
/// Applications need to include `PaStrings.delegate()` in their app's
/// `localizationDelegates` list, and the locales they support in the app's
/// `supportedLocales` list. For example:
///
/// ```dart
/// import 'l10n/pa_strings.dart';
///
/// return MaterialApp(
///   localizationsDelegates: PaStrings.localizationsDelegates,
///   supportedLocales: PaStrings.supportedLocales,
///   home: MyApplicationHome(),
/// );
/// ```
///
/// ## Update pubspec.yaml
///
/// Please make sure to update your pubspec.yaml to include the following
/// packages:
///
/// ```yaml
/// dependencies:
///   # Internationalization support.
///   flutter_localizations:
///     sdk: flutter
///   intl: any # Use the pinned version from flutter_localizations
///
///   # Rest of dependencies
/// ```
///
/// ## iOS Applications
///
/// iOS applications define key application metadata, including supported
/// locales, in an Info.plist file that is built into the application bundle.
/// To configure the locales supported by your app, you’ll need to edit this
/// file.
///
/// First, open your project’s ios/Runner.xcworkspace Xcode workspace file.
/// Then, in the Project Navigator, open the Info.plist file under the Runner
/// project’s Runner folder.
///
/// Next, select the Information Property List item, select Add Item from the
/// Editor menu, then select Localizations from the pop-up menu.
///
/// Select and expand the newly-created Localizations item then, for each
/// locale your application supports, add a new item and select the locale
/// you wish to add from the pop-up menu in the Value field. This list should
/// be consistent with the languages listed in the PaStrings.supportedLocales
/// property.
abstract class PaStrings {
  PaStrings(String locale) : localeName = intl.Intl.canonicalizedLocale(locale.toString());

  final String localeName;

  static PaStrings? of(BuildContext context) {
    return Localizations.of<PaStrings>(context, PaStrings);
  }

  static const LocalizationsDelegate<PaStrings> delegate = _PaStringsDelegate();

  /// A list of this localizations delegate along with the default localizations
  /// delegates.
  ///
  /// Returns a list of localizations delegates containing this delegate along with
  /// GlobalMaterialLocalizations.delegate, GlobalCupertinoLocalizations.delegate,
  /// and GlobalWidgetsLocalizations.delegate.
  ///
  /// Additional delegates can be added by appending to this list in
  /// MaterialApp. This list does not have to be used at all if a custom list
  /// of delegates is preferred or required.
  static const List<LocalizationsDelegate<dynamic>> localizationsDelegates = <LocalizationsDelegate<dynamic>>[
    delegate,
    GlobalMaterialLocalizations.delegate,
    GlobalCupertinoLocalizations.delegate,
    GlobalWidgetsLocalizations.delegate,
  ];

  /// A list of this localizations delegate's supported locales.
  static const List<Locale> supportedLocales = <Locale>[
    Locale('en'),
    Locale('zh')
  ];

  /// No description provided for @ego.
  ///
  /// In en, this message translates to:
  /// **'Alter ego'**
  String get ego;

  /// No description provided for @rules.
  ///
  /// In en, this message translates to:
  /// **'Guidelines'**
  String get rules;

  /// No description provided for @daily.
  ///
  /// In en, this message translates to:
  /// **'Daily review'**
  String get daily;

  /// No description provided for @save.
  ///
  /// In en, this message translates to:
  /// **'Save'**
  String get save;

  /// No description provided for @saved.
  ///
  /// In en, this message translates to:
  /// **'Saved'**
  String get saved;

  /// No description provided for @reload.
  ///
  /// In en, this message translates to:
  /// **'Reload'**
  String get reload;

  /// No description provided for @failed.
  ///
  /// In en, this message translates to:
  /// **'Could not complete. Try again.'**
  String get failed;

  /// No description provided for @auto.
  ///
  /// In en, this message translates to:
  /// **'Automatic daily review'**
  String get auto;

  /// No description provided for @threshold.
  ///
  /// In en, this message translates to:
  /// **'Repeated fixes'**
  String get threshold;

  /// No description provided for @safe.
  ///
  /// In en, this message translates to:
  /// **'L1 Guide simple tasks'**
  String get safe;

  /// No description provided for @observe.
  ///
  /// In en, this message translates to:
  /// **'Observe only'**
  String get observe;

  /// No description provided for @run.
  ///
  /// In en, this message translates to:
  /// **'Run review'**
  String get run;

  /// No description provided for @archive.
  ///
  /// In en, this message translates to:
  /// **'Review history'**
  String get archive;

  /// No description provided for @empty.
  ///
  /// In en, this message translates to:
  /// **'No reviews yet'**
  String get empty;

  /// No description provided for @smell.
  ///
  /// In en, this message translates to:
  /// **'Hotspots'**
  String get smell;

  /// No description provided for @tokens.
  ///
  /// In en, this message translates to:
  /// **'Effective / wasted tokens'**
  String get tokens;

  /// No description provided for @ask.
  ///
  /// In en, this message translates to:
  /// **'Ask'**
  String get ask;

  /// No description provided for @task.
  ///
  /// In en, this message translates to:
  /// **'Assign'**
  String get task;

  /// No description provided for @received.
  ///
  /// In en, this message translates to:
  /// **'Sent a message'**
  String get received;

  /// No description provided for @reply.
  ///
  /// In en, this message translates to:
  /// **'Replied to this conversation'**
  String get reply;

  /// No description provided for @unknown.
  ///
  /// In en, this message translates to:
  /// **'Session name unavailable'**
  String get unknown;

  /// No description provided for @working.
  ///
  /// In en, this message translates to:
  /// **'In progress'**
  String get working;

  /// No description provided for @returned.
  ///
  /// In en, this message translates to:
  /// **'Returned'**
  String get returned;

  /// No description provided for @error.
  ///
  /// In en, this message translates to:
  /// **'Call failed'**
  String get error;

  /// No description provided for @architecture.
  ///
  /// In en, this message translates to:
  /// **'Architecture refactor'**
  String get architecture;

  /// No description provided for @revision.
  ///
  /// In en, this message translates to:
  /// **'Guideline revision'**
  String get revision;

  /// No description provided for @invalid.
  ///
  /// In en, this message translates to:
  /// **'Enter five cron fields and a positive threshold'**
  String get invalid;

  /// No description provided for @count.
  ///
  /// In en, this message translates to:
  /// **'fixes'**
  String get count;
}

class _PaStringsDelegate extends LocalizationsDelegate<PaStrings> {
  const _PaStringsDelegate();

  @override
  Future<PaStrings> load(Locale locale) {
    return SynchronousFuture<PaStrings>(lookupPaStrings(locale));
  }

  @override
  bool isSupported(Locale locale) => <String>['en', 'zh'].contains(locale.languageCode);

  @override
  bool shouldReload(_PaStringsDelegate old) => false;
}

PaStrings lookupPaStrings(Locale locale) {


  // Lookup logic when only language code is specified.
  switch (locale.languageCode) {
    case 'en': return PaStringsEn();
    case 'zh': return PaStringsZh();
  }

  throw FlutterError(
    'PaStrings.delegate failed to load unsupported locale "$locale". This is likely '
    'an issue with the localizations generation tool. Please file an issue '
    'on GitHub with a reproducible sample app and the gen-l10n configuration '
    'that was used.'
  );
}
