'use strict';

const babelParser = require('@babel/parser');

const JS_PARSE_ERROR = {
    INVALID_INPUT: 'LWC_JS_PARSE_INVALID_INPUT',
    PARSE_FAILED: 'LWC_JS_PARSE_FAILED',
    UNSUPPORTED_STRUCTURE: 'LWC_JS_UNSUPPORTED_STRUCTURE'
};

const DECLARATION_KIND = {
    IMPORT: 'IMPORT',
    EXPORT_DEFAULT_CLASS: 'EXPORT_DEFAULT_CLASS',
    CONSTRUCTOR: 'CONSTRUCTOR',
    METHOD: 'METHOD',
    GETTER: 'GETTER',
    SETTER: 'SETTER',
    PROPERTY: 'PROPERTY',
    ARROW_PROPERTY: 'ARROW_PROPERTY',
    STATIC_BLOCK: 'STATIC_BLOCK',
    MODULE_DECLARATION: 'MODULE_DECLARATION',
    SOURCE_GAP: 'SOURCE_GAP',
    UNSUPPORTED: 'UNSUPPORTED'
};

class LwcMergeJavaScriptError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'LwcMergeJavaScriptError';
        this.code = code;
        this.details = details;
    }
}

const PARSER_PLUGINS = [
    'decorators-legacy',
    'classProperties',
    'classPrivateMethods',
    'classPrivateProperties',
    'classStaticBlock',
    'optionalChaining',
    'nullishCoalescingOperator'
];

function parseJavaScriptModule(content, filePath = 'module.js') {
    if (typeof content !== 'string') {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.INVALID_INPUT,
            'JavaScript content must be a UTF-8 string.'
        );
    }

    try {
        return babelParser.parse(content, {
            sourceType: 'module',
            errorRecovery: false,
            plugins: PARSER_PLUGINS,
            sourceFilename: filePath,
            allowReturnOutsideFunction: false
        });
    } catch (error) {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.PARSE_FAILED,
            'JavaScript parse failed.',
            { filePath, message: error.message }
        );
    }
}

function sliceNode(content, node) {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
            'AST node is missing source positions.',
            { type: node?.type }
        );
    }

    return content.slice(node.start, node.end);
}

function expandLeadingSourceRange(node) {
    let start = node.start;
    const end = node.end;

    if (Array.isArray(node.leadingComments)) {
        for (const comment of node.leadingComments) {
            if (typeof comment.start === 'number') {
                start = Math.min(start, comment.start);
            }
        }
    }

    return { start, end };
}

function expandNodeSourceRange(node) {
    return expandLeadingSourceRange(node);
}

function sliceDeclarationSource(content, node) {
    if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
            'AST node is missing source positions.',
            { type: node?.type }
        );
    }

    const { start, end } = expandLeadingSourceRange(node);

    return content.slice(start, end);
}

function decoratorNames(content, node) {
    return (node.decorators || [])
        .map((decorator) => {
            if (typeof decorator.start === 'number') {
                return sliceNode(content, decorator).trim();
            }

            return decorator.expression?.type || '';
        })
        .join(',');
}

function methodKeyName(keyNode, content) {
    if (!keyNode) {
        return null;
    }

    if (keyNode.type === 'Identifier') {
        return keyNode.name;
    }

    if (keyNode.type === 'StringLiteral') {
        return keyNode.value;
    }

    if (keyNode.type === 'PrivateName') {
        return `#${keyNode.id.name}`;
    }

    return sliceNode(content, keyNode);
}

function buildMemberDeclarationId(className, node, content) {
    const staticPrefix = node.static ? 'static' : 'instance';
    const keyName = methodKeyName(node.key, content);

    if (!keyName) {
        return null;
    }

    if (node.type === 'ClassMethod' && node.kind === 'constructor') {
        return `class:${className}:constructor`;
    }

    if (node.type === 'ClassMethod' && node.kind === 'get') {
        return `class:${className}:${staticPrefix}:getter:${keyName}`;
    }

    if (node.type === 'ClassMethod' && node.kind === 'set') {
        return `class:${className}:${staticPrefix}:setter:${keyName}`;
    }

    if (node.type === 'ClassMethod') {
        return `class:${className}:${staticPrefix}:method:${keyName}`;
    }

    if (node.type === 'StaticBlock') {
        return `class:${className}:static:block`;
    }

    if (node.type === 'ClassProperty' || node.type === 'ClassPrivateProperty') {
        const init = node.value;

        if (init && (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')) {
            return `class:${className}:${staticPrefix}:arrow:${keyName}`;
        }

        return `class:${className}:${staticPrefix}:property:${keyName}`;
    }

    return null;
}

function buildImportDeclarationId(node, content) {
    const source = node.source?.value || '';
    return `module:import:${source}:${sliceDeclarationSource(content, node)
        .replace(/\s+/g, ' ')
        .trim()}`;
}

function declarationKindFromId(declarationId, node, content) {
    if (declarationId.startsWith('module:import:')) {
        return DECLARATION_KIND.IMPORT;
    }

    if (declarationId.endsWith(':constructor')) {
        return DECLARATION_KIND.CONSTRUCTOR;
    }

    if (node?.type === 'ClassMethod' && node.kind === 'get') {
        return DECLARATION_KIND.GETTER;
    }

    if (node?.type === 'ClassMethod' && node.kind === 'set') {
        return DECLARATION_KIND.SETTER;
    }

    if (node?.type === 'ClassMethod') {
        return DECLARATION_KIND.METHOD;
    }

    if (declarationId.includes(':arrow:')) {
        return DECLARATION_KIND.ARROW_PROPERTY;
    }

    if (declarationId.includes(':property:')) {
        return DECLARATION_KIND.PROPERTY;
    }

    if (node?.type === 'StaticBlock') {
        return DECLARATION_KIND.STATIC_BLOCK;
    }

    return DECLARATION_KIND.UNSUPPORTED;
}

function extractGapRegions(content, declarations, fullRangeStart, fullRangeEnd) {
    const sorted = declarations
        .filter((item) => item.existsInFile)
        .sort((a, b) => a.start - b.start);
    const gaps = [];
    let cursor = fullRangeStart;

    for (const declaration of sorted) {
        if (declaration.start > cursor) {
            gaps.push({
                kind: 'GAP',
                start: cursor,
                end: declaration.start,
                text: content.slice(cursor, declaration.start)
            });
        }

        cursor = Math.max(cursor, declaration.end);
    }

    if (cursor < fullRangeEnd) {
        gaps.push({
            kind: 'GAP',
            start: cursor,
            end: fullRangeEnd,
            text: content.slice(cursor, fullRangeEnd)
        });
    }

    return gaps;
}

function pushGapDeclaration({
    declarations,
    seenIds,
    declarationId,
    text,
    start,
    end
}) {
    if (!text || text.length === 0) {
        return;
    }

    if (seenIds.has(declarationId)) {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
            'Duplicate source gap identity detected.',
            { declarationId }
        );
    }

    seenIds.add(declarationId);
    declarations.push({
        declarationId,
        name: 'source-gap',
        kind: DECLARATION_KIND.SOURCE_GAP,
        text,
        start,
        end,
        decorators: [],
        existsInFile: true,
        isGap: true
    });
}

function materializeStableGapDeclarations({
    content,
    declarations,
    seenIds,
    className,
    classBodyNode,
    exportDefaultNode
}) {
    const importDecls = declarations
        .filter((item) => item.kind === DECLARATION_KIND.IMPORT)
        .sort((a, b) => a.start - b.start);
    const classHeader = declarations.find((item) => item.isClassHeader);
    const classMembers = declarations.filter(
        (item) =>
            !item.isClassHeader &&
            item.kind !== DECLARATION_KIND.IMPORT &&
            item.kind !== DECLARATION_KIND.MODULE_DECLARATION &&
            item.kind !== DECLARATION_KIND.SOURCE_GAP
    );

    if (importDecls.length > 0 && importDecls[0].start > 0) {
        pushGapDeclaration({
            declarations,
            seenIds,
            declarationId: `module:gap:before:${importDecls[0].declarationId}`,
            text: content.slice(0, importDecls[0].start),
            start: 0,
            end: importDecls[0].start
        });
    }

    for (let index = 1; index < importDecls.length; index += 1) {
        const previous = importDecls[index - 1];
        const current = importDecls[index];

        pushGapDeclaration({
            declarations,
            seenIds,
            declarationId: `module:gap:before:${current.declarationId}`,
            text: content.slice(previous.end, current.start),
            start: previous.end,
            end: current.start
        });
    }

    if (classHeader) {
        const anchorStart =
            importDecls.length > 0
                ? importDecls[importDecls.length - 1].end
                : 0;

        if (anchorStart < classHeader.start) {
            pushGapDeclaration({
                declarations,
                seenIds,
                declarationId: `module:gap:before:${classHeader.declarationId}`,
                text: content.slice(anchorStart, classHeader.start),
                start: anchorStart,
                end: classHeader.start
            });
        }
    }

    const sortedMembers = [...classMembers].sort((a, b) => a.start - b.start);
    const classBodyGaps = extractGapRegions(
        content,
        sortedMembers,
        classBodyNode.start + 1,
        classBodyNode.end - 1
    );

    for (const gap of classBodyGaps) {
        const followingMember = sortedMembers.find(
            (member) => member.start >= gap.end
        );
        const anchorId = followingMember
            ? `before:${followingMember.declarationId}`
            : 'before-close';

        pushGapDeclaration({
            declarations,
            seenIds,
            declarationId: `class:${className}:gap:${anchorId}`,
            text: gap.text,
            start: gap.start,
            end: gap.end
        });
    }

    if (exportDefaultNode && exportDefaultNode.end < content.length) {
        const trailingText = content.slice(exportDefaultNode.end);

        if (trailingText.trim()) {
            pushGapDeclaration({
                declarations,
                seenIds,
                declarationId: 'module:gap:trailing-trivia',
                text: trailingText,
                start: exportDefaultNode.end,
                end: content.length
            });
        }
    }
}

/**
 * @returns {{ metadataName: string|null, declarations: object[], classHeader: object|null, exportDefault: object|null, gaps: object[] }}
 */
function analyzeLwcJavaScript({ content, filePath, metadataName }) {
    const ast = parseJavaScriptModule(content, filePath);
    const declarations = [];
    const seenIds = new Set();
    let className = null;
    let classBodyNode = null;
    let exportDefaultNode = null;
    let exportDefaultClassNode = null;

    for (const statement of ast.program.body) {
        if (
            statement.type !== 'ImportDeclaration' &&
            !(
                statement.type === 'ExportDefaultDeclaration' &&
                statement.declaration?.type === 'ClassDeclaration'
            )
        ) {
            const declarationId = `module:statement:${statement.start}`;
            declarations.push({
                declarationId,
                name: statement.type,
                kind: DECLARATION_KIND.MODULE_DECLARATION,
                text: sliceDeclarationSource(content, statement),
                ...expandNodeSourceRange(statement),
                decorators: [],
                existsInFile: true
            });
            continue;
        }

        if (statement.type === 'ImportDeclaration') {
            const declarationId = buildImportDeclarationId(statement, content);

            if (seenIds.has(declarationId)) {
                throw new LwcMergeJavaScriptError(
                    JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
                    'Duplicate import declaration identity detected.',
                    { declarationId }
                );
            }

            seenIds.add(declarationId);
            declarations.push({
                declarationId,
                name: statement.source.value,
                kind: DECLARATION_KIND.IMPORT,
                text: sliceDeclarationSource(content, statement),
                ...expandNodeSourceRange(statement),
                decorators: [],
                existsInFile: true
            });
            continue;
        }

        if (
            statement.type === 'ExportDefaultDeclaration' &&
            statement.declaration?.type === 'ClassDeclaration'
        ) {
            exportDefaultNode = statement;
            exportDefaultClassNode = statement.declaration;
            className = statement.declaration.id?.name || metadataName || null;
            classBodyNode = statement.declaration.body;

            if (!className) {
                throw new LwcMergeJavaScriptError(
                    JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
                    'Default exported class must have a declared class name for merge analysis.'
                );
            }

            const openBrace = content.indexOf('{', statement.declaration.body.start);
            const exportRange = expandNodeSourceRange(statement);
            const classHeaderText = content.slice(exportRange.start, openBrace + 1);

            declarations.push({
                declarationId: `module:export-default-class:${className}`,
                name: className,
                kind: DECLARATION_KIND.EXPORT_DEFAULT_CLASS,
                text: classHeaderText,
                start: exportRange.start,
                end: openBrace + 1,
                decorators: decoratorNames(content, statement.declaration),
                existsInFile: true,
                isClassHeader: true
            });
        }
    }

    if (!classBodyNode || !className) {
        throw new LwcMergeJavaScriptError(
            JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
            'Expected a default exported LWC component class.'
        );
    }

  for (const member of classBodyNode.body) {
        const declarationId = buildMemberDeclarationId(className, member, content);

        if (!declarationId) {
            throw new LwcMergeJavaScriptError(
                JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
                'Unsupported class member type.',
                { type: member.type }
            );
        }

        if (seenIds.has(declarationId)) {
            throw new LwcMergeJavaScriptError(
                JS_PARSE_ERROR.UNSUPPORTED_STRUCTURE,
                'Duplicate declaration identity detected.',
                { declarationId }
            );
        }

        seenIds.add(declarationId);
        declarations.push({
            declarationId,
            name: methodKeyName(member.key, content),
            kind: declarationKindFromId(declarationId, member, content),
            text: sliceDeclarationSource(content, member),
            ...expandNodeSourceRange(member),
            decorators: decoratorNames(content, member),
            existsInFile: true
        });
    }

    materializeStableGapDeclarations({
        content,
        declarations,
        seenIds,
        className,
        classBodyNode,
        exportDefaultNode
    });

    const gaps = declarations.filter((item) => item.kind === DECLARATION_KIND.SOURCE_GAP);

    return {
        metadataName: className,
        declarations,
        className,
        exportDefaultStart: exportDefaultNode?.start ?? null,
        exportDefaultEnd: exportDefaultNode?.end ?? null,
        classBodyStart: classBodyNode.start,
        classBodyEnd: classBodyNode.end,
        gaps
    };
}

module.exports = {
    parseJavaScriptModule,
    analyzeLwcJavaScript,
    sliceNode,
    sliceDeclarationSource,
    expandNodeSourceRange,
    extractGapRegions,
    materializeStableGapDeclarations,
    LwcMergeJavaScriptError,
    JS_PARSE_ERROR,
    DECLARATION_KIND,
    PARSER_PLUGINS
};