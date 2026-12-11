import 'dart:convert';

import 'package:meta/meta.dart';
import 'package:path/path.dart' as path;

/// Restrictive CSP for broker-independent HTML preview hardening.
///
/// This policy intentionally prioritizes runtime safety over permissiveness:
/// scripts are disabled, most navigation/cross-document primitives are
/// disabled,
/// and only static assets needed for local previews are allowed from local/data
/// schemes.
const String sessionArtifactPreviewRestrictiveContentSecurityPolicy =
    "default-src 'none'; script-src 'none'; form-action 'none'; "
    "object-src 'none'; frame-ancestors 'none'; frame-src 'none'; "
    "child-src 'none'; worker-src 'none'; connect-src 'none'; "
    "media-src 'self' data: file:; img-src 'self' data: file:; "
    "style-src 'self' 'unsafe-inline' data: file:; "
    "font-src 'self' data: file:; "
    "manifest-src 'none'; base-uri 'none';";

/// Self-contained interactive documents only. Deliberately separate from the
/// legacy restrictive local-file policy: no file:, self or network source
/// grants, evaluation or workers. This is not a universal network firewall.
const String sessionArtifactPreviewInteractiveContentSecurityPolicy =
    "default-src 'none'; script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; img-src data:; "
    'font-src data:; media-src data:; '
    "connect-src 'none'; frame-src 'none'; child-src 'none'; "
    "worker-src 'none'; "
    "object-src 'none'; base-uri 'none'; "
    "form-action 'none'; manifest-src 'none';";

/// A trusted containing document establishes CSP BEFORE parsing any artifact
/// bytes. srcdoc inherits that policy, including when the artifact has
/// malformed metadata or its own additional CSP. The parent's frame-src
/// also denies the child's self-navigation before a request can be sent.
///
/// Every path (embedded, native and staged external HTML) uses this envelope.
/// The child has an opaque origin and cannot edit its parent or access storage.
/// XHTML inputs are intentionally interpreted as HTML, like all srcdoc inputs;
/// staged wrappers must therefore always be served/opened as text/html.
String prepareInteractiveHtmlDocument(String html) =>
    _wrapper(const HtmlEscape().convert(html));

String _wrapper(String escapedChild, {String relay = ''}) =>
    '''
<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
content="$sessionArtifactPreviewInteractiveContentSecurityPolicy">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HTML</title>$relay</head><body style="margin:0">
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="HTML"
style="border:0;position:fixed;inset:0;width:100%;height:100%"
srcdoc="$escapedChild"></iframe></body></html>''';

/// Tags a storage snapshot on its way from the artifact to the host.
const String interactiveHtmlStorageMessagePrefix = 'cosyncing-html-storage:';

/// The native JavaScript channel the trusted wrapper relays snapshots through.
///
/// Its only effect is replacing the bound document's own storage snapshot.
const String interactiveHtmlStorageChannel = 'CosyncingHtmlStorage';

/// Per-document `localStorage` quota, in UTF-16 code units of keys plus
/// values: the unit browsers count it in.
const int interactiveHtmlStorageQuota = 512 * 1024;

/// Leading comments, processing instructions and the doctype. The storage shim
/// goes after them: a script before the doctype would force quirks mode.
final RegExp _prologPattern = RegExp(
  r'^\uFEFF?(?:\s|<!--[\s\S]*?-->|<\?[^>]*>)*<!doctype\b[^>]*>',
  caseSensitive: false,
);

/// One interactive revision for an embedded pane, escaped once and opened with
/// the document's current storage on every start.
///
/// The opaque-origin child cannot use the browser's `localStorage`. A host
/// shim stands in for it, seeded from the saved snapshot, and posts each
/// change to the trusted wrapper. The wrapper relays only its own child's
/// tagged messages, to the app window on web or to
/// [interactiveHtmlStorageChannel] natively. The host decides which document
/// a snapshot belongs to; the artifact supplies only the data.
@immutable
final class InteractiveHtmlDocument {
  /// Prepares [source] once per content revision.
  factory InteractiveHtmlDocument(String source) {
    const escape = HtmlEscape();
    final split = _prologPattern.matchAsPrefix(source)?.end ?? 0;
    return InteractiveHtmlDocument._(
      source,
      escape.convert(source.substring(0, split)),
      escape.convert(source.substring(split)),
    );
  }

  const InteractiveHtmlDocument._(this.source, this._prolog, this._body);

  /// The artifact's bytes, as text.
  final String source;
  final String _prolog;
  final String _body;

  /// The wrapper to load, with [storage] as the document's `localStorage`.
  String wrapper(Map<String, String> storage) {
    // `<` cannot end the script early; the attribute escape is the outer layer.
    final seed = jsonEncode(storage).replaceAll('<', r'\u003c');
    final shim = '<script>$_storageShim($seed)</script>';
    return _wrapper(
      '$_prolog${const HtmlEscape().convert(shim)}$_body',
      relay: _storageRelay,
    );
  }

  @override
  bool operator ==(Object other) =>
      other is InteractiveHtmlDocument && other.source == source;

  @override
  int get hashCode => source.hashCode;
}

/// Decodes one relayed snapshot, or null when it is not a valid one.
Map<String, String>? decodeInteractiveHtmlStorageMessage(String message) {
  if (!message.startsWith(interactiveHtmlStorageMessagePrefix)) return null;
  final body = message.substring(interactiveHtmlStorageMessagePrefix.length);
  // JSON escaping at most sextuples a code unit; reject before decoding.
  if (body.length > interactiveHtmlStorageQuota * 6 + 1024) return null;
  final Object? decoded;
  try {
    decoded = jsonDecode(body);
  } on FormatException {
    return null;
  }
  if (decoded is! Map<String, dynamic>) return null;
  var size = 0;
  final items = <String, String>{};
  for (final MapEntry(:key, :value) in decoded.entries) {
    if (value is! String) return null;
    size += key.length + value.length;
    if (size > interactiveHtmlStorageQuota) return null;
    items[key] = value;
  }
  return Map.unmodifiable(items);
}

// Runs first in the child. Captures what it needs before artifact code can
// replace globals; an artifact sabotaging its own storage affects nothing else.
const String _storageShim =
    '''
(function(seed){var parentWindow=parent,stringify=JSON.stringify,
later=queueMicrotask.bind(window),own=Object.prototype.hasOwnProperty,
items=Object.create(null),size=0,queued=false,
quota=$interactiveHtmlStorageQuota,prefix="$interactiveHtmlStorageMessagePrefix";
for(var k in seed)if(own.call(seed,k)){items[k]=String(seed[k]);size+=k.length+items[k].length;}
function flush(){queued=false;parentWindow.postMessage(prefix+stringify(items),"*");}
function changed(){if(!queued){queued=true;later(flush);}}
var api={
getItem:function(k){k=String(k);return k in items?items[k]:null;},
setItem:function(k,v){k=String(k);v=String(v);
var next=size-(k in items?k.length+items[k].length:0)+k.length+v.length;
if(next>quota)throw new DOMException("The quota has been exceeded.","QuotaExceededError");
if(items[k]===v)return;items[k]=v;size=next;changed();},
removeItem:function(k){k=String(k);if(!(k in items))return;
size-=k.length+items[k].length;delete items[k];changed();},
clear:function(){if(!size&&!Object.keys(items).length)return;
items=Object.create(null);size=0;changed();},
key:function(i){var keys=Object.keys(items);i=Math.floor(Number(i))||0;
return i>=0&&i<keys.length?keys[i]:null;}};
var proto=typeof Storage==="function"?Storage.prototype:Object.prototype;
var storage=new Proxy(Object.create(proto),{
get:function(t,p){if(p==="length")return Object.keys(items).length;
if(typeof p==="string"&&own.call(api,p))return api[p];
if(typeof p==="string"&&p in items)return items[p];return Reflect.get(t,p);},
set:function(t,p,v){if(typeof p!=="string")return false;api.setItem(p,v);return true;},
deleteProperty:function(t,p){if(typeof p==="string")api.removeItem(p);return true;},
has:function(t,p){return (typeof p==="string"&&p in items)||p in t;},
ownKeys:function(){return Object.keys(items);},
getOwnPropertyDescriptor:function(t,p){if(typeof p==="string"&&p in items)
return{value:items[p],writable:true,enumerable:true,configurable:true};}});
try{Object.defineProperty(window,"localStorage",{configurable:true,
enumerable:true,get:function(){return storage;}});}catch(e){}
})''';

// Trusted wrapper, outside the child's reach. Relays only its child's tagged
// strings; the native channel exists only in embedded WebViews.
const String _storageRelay =
    '''
<script>addEventListener("message",function(e){
var f=document.querySelector("iframe"),d=e.data;
if(!f||e.source!==f.contentWindow||typeof d!=="string"||
d.lastIndexOf("$interactiveHtmlStorageMessagePrefix",0)!==0)return;
var c=window.$interactiveHtmlStorageChannel;
if(c&&typeof c.postMessage==="function")c.postMessage(d);
else if(parent!==window)parent.postMessage(d,"*");});</script>''';

/// Helpers for detecting and hardening cached HTML artifact previews.
///
/// Rendering behavior for preview hardening is documented in:
/// docs/architecture/client-ui.md
final class SessionArtifactPreviewHtmlPolicy {
  SessionArtifactPreviewHtmlPolicy._();

  /// Returns true when an artifact should be treated as HTML preview content.
  static bool isHtmlArtifactPreview({
    required String fileName,
    String? contentType,
  }) {
    final normalizedContentType = contentType?.toLowerCase();
    if (normalizedContentType != null) {
      final mimeType = normalizedContentType.split(';').first.trim();
      if (mimeType == 'text/html' || mimeType == 'application/xhtml+xml') {
        return true;
      }
    }

    final normalizedFileName = fileName
        .split('?')
        .first
        .split('#')
        .first
        .toLowerCase();
    final extension = path.extension(normalizedFileName);
    return extension == '.html' || extension == '.htm' || extension == '.xhtml';
  }

  /// Returns the hardened HTML with a restrictive CSP meta tag injected.
  ///
  /// Existing CSP tags are removed so broker/artifact content cannot relax the
  /// app policy.
  static String injectRestrictiveContentSecurityPolicy(
    String html, {
    String policy = sessionArtifactPreviewRestrictiveContentSecurityPolicy,
  }) {
    final sanitizedContentType = _removeExistingContentSecurityPolicyMetaTags(
      html,
    );
    final sanitizedPopupAndDownloadAttributes =
        _stripPopupAndDownloadAttributesFromTags(sanitizedContentType);
    if (policy.isEmpty) {
      return sanitizedPopupAndDownloadAttributes;
    }

    final cspTag = _buildContentSecurityPolicyTag(policy);
    return _injectPolicyTag(
      sanitizedPopupAndDownloadAttributes,
      cspTag,
    );
  }

  static final _metaTagPattern = RegExp(
    r'<meta\b[^>]*>',
    caseSensitive: false,
    dotAll: true,
  );
  static final _cspMetaAttributePattern = RegExp(
    r'''(?:http-equiv|name)\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy)''',
    caseSensitive: false,
  );

  static final _headOpenPattern = RegExp(
    r'<head\b[^>]*>',
    caseSensitive: false,
    dotAll: true,
  );
  static final _htmlOpenPattern = RegExp(
    r'<html\b[^>]*>',
    caseSensitive: false,
    dotAll: true,
  );
  static final _bodyOpenPattern = RegExp(
    r'<body\b[^>]*>',
    caseSensitive: false,
    dotAll: true,
  );
  static final _doctypePattern = RegExp(
    r'^\s*<!doctype\b[^>]*>',
    caseSensitive: false,
    dotAll: true,
  );
  static final _tagPattern = RegExp(
    '<[^>]+>',
    caseSensitive: false,
    dotAll: true,
  );

  static String _buildContentSecurityPolicyTag(String policy) {
    return '<meta http-equiv="Content-Security-Policy" content="$policy" />';
  }

  static String _removeExistingContentSecurityPolicyMetaTags(String html) {
    return html.replaceAllMapped(_metaTagPattern, (match) {
      final metaTag = match.group(0)!;
      if (_cspMetaAttributePattern.hasMatch(metaTag)) {
        return '';
      }

      return metaTag;
    });
  }

  static String _stripPopupAndDownloadAttributesFromTags(String html) {
    return html.replaceAllMapped(_tagPattern, (match) {
      final tag = match.group(0)!;
      if (tag.startsWith('</')) {
        return tag;
      }
      if (tag.startsWith('<!')) {
        return tag;
      }

      return _removePopupAndDownloadAttributesFromTag(tag);
    });
  }

  static String _removePopupAndDownloadAttributesFromTag(String tag) {
    final output = StringBuffer();
    var index = 0;

    while (index < tag.length) {
      final char = tag[index];
      if (!_isHtmlAttributeNameStart(char)) {
        output.write(char);
        index++;
        continue;
      }

      final nameStart = index;
      while (index < tag.length && _isHtmlAttributeNameChar(tag[index])) {
        index++;
      }
      final attributeName = tag.substring(nameStart, index);
      final valueEnd = _skipHtmlAttributeValue(tag, index);
      if (!_isPopupOrDownloadAttributeName(attributeName)) {
        output.write(tag.substring(nameStart, valueEnd));
        index = valueEnd;
        continue;
      }

      index = valueEnd;
      if (output.isNotEmpty &&
          output.toString().endsWith(' ') &&
          index < tag.length &&
          tag[index] == ' ') {
        index++;
      }
    }

    return output
        .toString()
        .replaceAll(RegExp(r'\s+>'), '>')
        .replaceAll(RegExp(r'\s+/>'), '/>')
        .replaceAll(RegExp(r'\s{2,}'), ' ')
        .trimLeft();
  }

  static bool _isPopupOrDownloadAttributeName(String attributeName) {
    final normalized = attributeName.toLowerCase();
    return normalized == 'target' || normalized == 'download';
  }

  static int _skipHtmlAttributeValue(String tag, int index) {
    var cursor = index;
    while (cursor < tag.length && _isHtmlWhitespace(tag[cursor])) {
      cursor++;
    }
    if (cursor >= tag.length || tag[cursor] != '=') {
      return cursor;
    }

    cursor++;
    while (cursor < tag.length && _isHtmlWhitespace(tag[cursor])) {
      cursor++;
    }
    if (cursor >= tag.length) {
      return cursor;
    }

    final quote = tag[cursor];
    if (quote == '"' || quote == "'") {
      cursor++;
      while (cursor < tag.length && tag[cursor] != quote) {
        cursor++;
      }
      return cursor < tag.length ? cursor + 1 : cursor;
    }

    while (cursor < tag.length &&
        !_isHtmlWhitespace(tag[cursor]) &&
        tag[cursor] != '>' &&
        tag[cursor] != '/') {
      cursor++;
    }
    return cursor;
  }

  static bool _isHtmlWhitespace(String char) => char.trim().isEmpty;

  static bool _isHtmlAttributeNameStart(String char) {
    final codeUnit = char.codeUnitAt(0);
    return (codeUnit >= 65 && codeUnit <= 90) ||
        (codeUnit >= 97 && codeUnit <= 122) ||
        char == '_' ||
        char == ':';
  }

  static bool _isHtmlAttributeNameChar(String char) {
    final codeUnit = char.codeUnitAt(0);
    return _isHtmlAttributeNameStart(char) ||
        (codeUnit >= 48 && codeUnit <= 57) ||
        char == '-' ||
        char == '.';
  }

  static String _injectPolicyTag(String html, String policyTag) {
    final headBlock = '<head>\n$policyTag\n</head>\n';
    final headOpen = _headOpenPattern.firstMatch(html);
    if (headOpen != null) {
      return html.replaceRange(
        headOpen.end,
        headOpen.end,
        '\n$policyTag',
      );
    }

    final htmlOpen = _htmlOpenPattern.firstMatch(html);
    if (htmlOpen != null) {
      return '${html.substring(0, htmlOpen.end)}\n'
          '$headBlock'
          '${html.substring(htmlOpen.end)}';
    }

    final bodyOpen = _bodyOpenPattern.firstMatch(html);
    if (bodyOpen != null) {
      return '${html.substring(0, bodyOpen.start)}'
          '$headBlock'
          '${html.substring(bodyOpen.start)}';
    }

    final doctypeMatch = _doctypePattern.firstMatch(html);
    if (doctypeMatch != null) {
      return '${html.substring(0, doctypeMatch.end)}\n'
          '$headBlock'
          '${html.substring(doctypeMatch.end)}';
    }

    return headBlock + html;
  }
}
