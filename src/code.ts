import { Override, ScanResult, PropertyValue, UIMessage, PluginMessage, DebugData, DebugInstanceData, DebugNodeOverride } from './types';

// Show the UI
figma.showUI(__html__, { width: 540, height: 600 });

// Handle messages from UI
figma.ui.onmessage = async (msg: UIMessage) => {
    try {
        switch (msg.type) {
            case 'scan':
                await handleScan(msg.mode || 'selection');
                break;
            case 'revert':
                if (msg.override) {
                    await handleRevert(msg.override);
                }
                break;
            case 'revert-all':
                if (msg.overrides) {
                    await handleRevertAll(msg.overrides);
                }
                break;
            case 'go-to-node':
                if (msg.nodeId) {
                    await handleGoToNode(msg.nodeId);
                }
                break;
            case 'debug':
                await handleDebug(msg.mode || 'selection');
                break;
        }
    } catch (error) {
        sendError(error instanceof Error ? error.message : 'Unknown error occurred');
    }
};

// ============================================
// SCAN LOGIC
// ============================================

async function handleScan(mode: 'selection' | 'page'): Promise<void> {
    let instances: InstanceNode[] = [];

    if (mode === 'selection') {
        const selection = figma.currentPage.selection;
        if (selection.length === 0) {
            sendMessage({ type: 'no-selection' });
            return;
        }

        for (const node of selection) {
            instances.push(...collectInstances(node));
        }
    } else {
        // Page scan
        instances = collectInstances(figma.currentPage);
    }

    if (instances.length === 0) {
        sendMessage({
            type: 'scan-result',
            result: { totalInstances: 0, overrides: [], errors: [] }
        });
        return;
    }

    const result = await scanAllInstances(instances);
    sendMessage({ type: 'scan-result', result });
}

function collectInstances(node: BaseNode): InstanceNode[] {
    const instances: InstanceNode[] = [];

    if (node.type === 'INSTANCE') {
        // This is a top-level instance, add it
        instances.push(node);
        // Don't recurse into its children - we handle nested instances differently
    } else if ('children' in node) {
        // Frame, group, page, etc. - collect instances from children
        for (const child of (node as ChildrenMixin).children) {
            instances.push(...collectInstances(child));
        }
    }

    return instances;
}

async function scanAllInstances(instances: InstanceNode[]): Promise<ScanResult> {
    // Clear cache for fresh scan
    mainCompCache.clear();

    const allOverrides: Override[] = [];
    const errors: string[] = [];

    for (const instance of instances) {
        try {
            const overrides = await scanInstanceOverrides(instance);
            allOverrides.push(...overrides);
        } catch (error) {
            errors.push(`Error scanning ${instance.name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }

    return {
        totalInstances: instances.length,
        overrides: allOverrides,
        errors
    };
}

async function scanInstanceOverrides(instance: InstanceNode): Promise<Override[]> {
    const overrides: Override[] = [];
    const mainComponent = await instance.getMainComponentAsync();

    if (!mainComponent) {
        return overrides;
    }

    const isLibraryComponent = mainComponent.remote;

    // Get the overrides from the instance
    const instanceOverrides = instance.overrides;

    if (!instanceOverrides || instanceOverrides.length === 0) {
        return overrides;
    }

    for (const override of instanceOverrides) {
        const nodeId = override.id;
        const overriddenFields = override.overriddenFields;

        // Get the node in the instance
        const instanceNode = await figma.getNodeByIdAsync(nodeId) as SceneNode;
        if (!instanceNode) continue;



        // Find corresponding node in main component
        // Fallback to mainComponent so we still report something if mapping fails
        const mappedMainNode = await findCorrespondingNode(instanceNode, instance, mainComponent)
            || mainComponent;

        // Detect if this is a swapped slot instance
        const swapInfo = await detectSlotSwap(instanceNode, mappedMainNode);

        // If this is a swapped slot, record the swap as its own override
        if (swapInfo) {
            overrides.push({
                instanceId: instance.id,
                instanceName: instance.name,
                nodeId: nodeId,
                nodePath: getNodePath(instanceNode, instance),
                property: 'instanceSwap',
                originalValue: swapInfo.fromName,
                originalRaw: swapInfo.fromId,
                overriddenValue: swapInfo.toName,
                isLibraryComponent
            });
        }

        // Get the correct baseline for comparison
        // If swapped, baseline is the resolved component; otherwise use mapped main node
        const baselineNode = await getCompareBaselineNode(instanceNode, mappedMainNode);
        if (!baselineNode) continue;

        // Process each overridden field
        // Skip component properties and variant properties
        const ignoredProperties = new Set([
            'componentPropertyReferences',
            'exposedInstances',
            'mainComponent',
            'variantProperties',
            'componentProperties',
            'componentPropertyDefinitions'
        ]);

        // Check if boundVariables is in the overridden fields
        const hasBoundVariablesOverride = (overriddenFields as string[]).includes('boundVariables');

        // Get bound variable keys from both sides to prevent duplicates
        const instanceBoundVars = (instanceNode as any).boundVariables || {};
        const baselineBoundVars = (baselineNode as any).boundVariables || {};

        // Union of keys (covers bind, unbind, swap scenarios)
        const boundVarProps = new Set<string>([
            ...Object.keys(instanceBoundVars),
            ...Object.keys(baselineBoundVars),
        ]);

        // Handle boundVariables expansion first (before the loop)
        if (hasBoundVariablesOverride) {
            const expandedOverrides = await expandBoundVariables(
                instanceNode,
                baselineNode,
                instance,
                nodeId,
                isLibraryComponent
            );
            overrides.push(...expandedOverrides);
        }

        // Style-backed properties that duplicate each other
        // When styleId changes, suppress the raw property to avoid duplicates
        const STYLE_BACKED: Array<[string, string]> = [
            ['effectStyleId', 'effects'],
            ['fillStyleId', 'fills'],
            ['strokeStyleId', 'strokes'],
            ['gridStyleId', 'layoutGrids'],
        ];

        // Compute suppression set only when the styleId truly changed
        // If styleId didn't change but the raw property changed, we keep the raw property diff
        const suppressFields = new Set<string>();

        for (const [styleIdField, rawField] of STYLE_BACKED) {
            if (!(overriddenFields as string[]).includes(styleIdField)) continue;
            if (!(overriddenFields as string[]).includes(rawField)) continue;

            const curStyle = await getPropertyValue(instanceNode, styleIdField);
            const baseStyle = await getPropertyValue(baselineNode, styleIdField);

            if (curStyle.displayValue !== baseStyle.displayValue) {
                suppressFields.add(rawField);
            }
        }

        for (const field of overriddenFields) {
            // Skip component/variant related properties
            if (ignoredProperties.has(field)) continue;

            // Skip properties that reference component properties
            if (field.startsWith('componentProperty')) continue;

            // Already handled boundVariables above
            if ((field as string) === 'boundVariables') continue;

            // Skip style-backed raw properties when styleId changed
            if (suppressFields.has(field)) continue;

            // Prevent duplicates: BV wins for BV-backed props
            if (hasBoundVariablesOverride && boundVarProps.has(field)) {
                continue;
            }

            try {
                const currentValue = await getPropertyValue(instanceNode, field);
                const originalValue = await getPropertyValue(baselineNode, field);

                // Only add if values are actually different
                if (currentValue.displayValue !== originalValue.displayValue) {
                    overrides.push({
                        instanceId: instance.id,
                        instanceName: instance.name,
                        nodeId: nodeId,
                        nodePath: getNodePath(instanceNode, instance),
                        property: field,
                        originalValue: originalValue.displayValue,
                        originalRaw: originalValue.rawValue,
                        overriddenValue: currentValue.displayValue,
                        isLibraryComponent
                    });
                }
            } catch (error) {
                // Skip properties we can't read
                console.error(`Error reading property ${field}:`, error);
            }
        }
    }

    return overrides;
}

// ============================================
// NODE PATH & MAPPING
// ============================================

function getNodePath(node: SceneNode, root: SceneNode): string {
    const path: string[] = [];
    let current: BaseNode | null = node;

    while (current && current.id !== root.id) {
        if ('name' in current) {
            path.unshift(current.name);
        }
        current = current.parent;
    }

    return path.join(' > ') || node.name;
}

// ============================================
// INSTANCE-BOUNDARY-AWARE NODE MATCHING
// ============================================

type PathSeg = {
    idx: number;
    node: SceneNode; // instance-side node at this segment
};

function buildPathSegments(target: SceneNode, root: InstanceNode): PathSeg[] {
    const segs: PathSeg[] = [];
    let current: BaseNode | null = target;

    while (current && current.id !== root.id) {
        const parent: BaseNode | null = current.parent;
        if (!parent || !('children' in parent)) break;

        const idx = (parent as ChildrenMixin).children.findIndex(c => c.id === current!.id);
        if (idx === -1) break;

        segs.unshift({ idx, node: current as SceneNode });
        current = parent;
    }

    return segs;
}

// Cache to avoid repeated getMainComponentAsync calls
const mainCompCache = new Map<string, ComponentNode | null>();

async function getResolvedMainComponent(inst: InstanceNode): Promise<ComponentNode | null> {
    if (mainCompCache.has(inst.id)) return mainCompCache.get(inst.id)!;
    const mc = await inst.getMainComponentAsync();
    mainCompCache.set(inst.id, mc);
    return mc;
}

async function findCorrespondingNode(
    instanceNode: SceneNode,
    rootInstance: InstanceNode,
    rootMainComponent: ComponentNode
): Promise<SceneNode | null> {
    // ✅ Root instance maps to the main component root
    if (instanceNode.id === rootInstance.id) {
        return rootMainComponent;
    }

    const path = buildPathSegments(instanceNode, rootInstance);

    let mainCursor: BaseNode = rootMainComponent;

    for (let i = 0; i < path.length; i++) {
        const { idx, node: instSideNode } = path[i];

        // mainCursor must have children for index-walk
        if (!('children' in mainCursor)) return null;

        const mainChildren = (mainCursor as ChildrenMixin).children;
        if (idx >= mainChildren.length) return null;

        const mainChild = mainChildren[idx] as SceneNode;

        const isLast = i === path.length - 1;
        if (isLast) {
            return mainChild;
        }

        // 👇 critical fix:
        // If the instance-side node we just stepped into is an INSTANCE,
        // then the *next* indices are inside that nested instance.
        // So switch mainCursor to that nested instance's RESOLVED main component
        // (which reflects componentProperties/variant selection).
        if (instSideNode.type === 'INSTANCE') {
            const resolved = await getResolvedMainComponent(instSideNode as InstanceNode);
            if (!resolved) return null;
            mainCursor = resolved; // teleport into correct variant/component
            continue;
        }

        // normal descent
        mainCursor = mainChild;
    }

    return null;
}

// ============================================
// SWAP-SLOT DETECTION
// ============================================

interface SlotSwapInfo {
    isSwapped: boolean;
    fromName: string;
    toName: string;
    fromId: string;
    toId: string;
}

/**
 * Detect if an instance node is swapped to a different component than the default slot.
 */
async function detectSlotSwap(
    instanceNode: SceneNode,
    mainNode: SceneNode | null
): Promise<SlotSwapInfo | null> {
    if (!mainNode) return null;
    if (instanceNode.type !== 'INSTANCE') return null;

    const instMC = await (instanceNode as InstanceNode).getMainComponentAsync();
    if (!instMC) return null;

    if (mainNode.type === 'INSTANCE') {
        const mainMC = await (mainNode as InstanceNode).getMainComponentAsync();

        // If they point to different components, this is a swapped slot
        if (mainMC && instMC.id !== mainMC.id) {
            return {
                isSwapped: true,
                fromName: mainMC.name,
                toName: instMC.name,
                fromId: mainMC.id,
                toId: instMC.id
            };
        }
    }

    return null;
}

/**
 * Get the correct baseline node for comparison.
 * If the instance node is a swapped slot, use its resolved main component as baseline.
 */
async function getCompareBaselineNode(
    instanceNode: SceneNode,
    mainNode: SceneNode | null
): Promise<SceneNode | null> {
    if (!mainNode) return null;

    // If we're comparing an INSTANCE node, ensure baseline uses the *same resolved component*
    if (instanceNode.type === 'INSTANCE') {
        const instMC = await (instanceNode as InstanceNode).getMainComponentAsync();

        if (mainNode.type === 'INSTANCE') {
            const mainMC = await (mainNode as InstanceNode).getMainComponentAsync();

            // If they point to different components, this is a swapped slot.
            // Baseline should be the resolved component (instMC), NOT the default slot instance (mainNode).
            if (instMC && mainMC && instMC.id !== mainMC.id) {
                return instMC; // ComponentNode is a SceneNode, good baseline for "original"
            }
        }

        // If mainNode isn't an instance (rare), still prefer resolved main component
        if (instMC && mainNode.type !== 'INSTANCE') {
            return instMC;
        }
    }

    return mainNode;
}

// ============================================
// BOUND VARIABLES EXPANSION
// ============================================

// All properties that can be bound to variables
const BOUND_VARIABLE_PROPERTIES = [
    // Layout & Dimensions
    'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
    // Auto Layout (Padding & Spacing)
    'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
    'itemSpacing', 'counterAxisSpacing',
    // Corner Radius
    'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius',
    // Stroke
    'strokeWeight', 'strokeTopWeight', 'strokeBottomWeight', 'strokeLeftWeight', 'strokeRightWeight',
    // Paints
    'fills', 'strokes',
    // Effects
    'effects',
    // Text
    'fontFamily', 'fontSize', 'fontStyle', 'fontWeight',
    'letterSpacing', 'lineHeight', 'paragraphSpacing', 'paragraphIndent',
    'characters',
    // Visibility & Opacity
    'visible', 'opacity'
];

async function expandBoundVariables(
    instanceNode: SceneNode,
    mainNode: SceneNode,
    instance: InstanceNode,
    nodeId: string,
    isLibraryComponent: boolean
): Promise<Override[]> {
    const overrides: Override[] = [];

    const instanceBoundVars = (instanceNode as any).boundVariables || {};
    const mainBoundVars = (mainNode as any).boundVariables || {};

    // Get all unique properties from both instance and main
    const allProperties = new Set([
        ...Object.keys(instanceBoundVars),
        ...Object.keys(mainBoundVars)
    ]);

    for (const property of allProperties) {
        // Skip if not a known bound variable property
        if (!BOUND_VARIABLE_PROPERTIES.includes(property)) continue;

        const instanceBinding = instanceBoundVars[property];
        const mainBinding = mainBoundVars[property];

        // Get variable names for both
        const instanceVarName = await getVariableNameFromBinding(instanceBinding);
        const mainVarName = await getVariableNameFromBinding(mainBinding);

        // Get actual property values
        const instanceRawValue = (instanceNode as any)[property];
        const mainRawValue = (mainNode as any)[property];

        // Build display strings - show variable name if bound, else show raw value
        const instanceDisplay = instanceVarName
            ? instanceVarName
            : formatDisplayValue(instanceRawValue);
        const mainDisplay = mainVarName
            ? mainVarName
            : formatDisplayValue(mainRawValue);

        if (instanceDisplay !== mainDisplay) {
            // Extract binding ID if original was a variable
            const originalBindingId = getBindingId(mainBinding);

            overrides.push({
                instanceId: instance.id,
                instanceName: instance.name,
                nodeId: nodeId,
                nodePath: getNodePath(instanceNode, instance),
                property: property,
                originalValue: mainDisplay,
                originalRaw: mainRawValue,
                originalBindingId: originalBindingId,  // Store binding ID for rebinding
                overriddenValue: instanceDisplay,
                isLibraryComponent
            });
        }
    }

    return overrides;
}

// Helper to extract binding ID from a binding object
function getBindingId(binding: any): string | undefined {
    if (!binding) return undefined;

    if (Array.isArray(binding)) {
        return binding[0] && binding[0].id ? binding[0].id : undefined;
    } else if (typeof binding === 'object' && binding.id) {
        return binding.id;
    } else if (typeof binding === 'string') {
        return binding;
    }

    return undefined;
}

// Format a raw property value for display
function formatDisplayValue(value: any): string {
    if (value === undefined || value === null) {
        return 'none';
    }
    if (typeof value === 'number') {
        return String(value);
    }
    if (typeof value === 'boolean') {
        return String(value);
    }
    if (typeof value === 'string') {
        return value.length > 30 ? value.substring(0, 27) + '...' : value;
    }
    if (Array.isArray(value)) {
        return `[${value.length} items]`;
    }
    if (typeof value === 'object') {
        return JSON.stringify(value).substring(0, 30);
    }
    return String(value);
}

async function getVariableNameFromBinding(binding: any): Promise<string | null> {
    if (!binding) return null;

    let bindingId: string | undefined;

    // Handle array bindings (like fills, strokes)
    if (Array.isArray(binding)) {
        if (binding.length === 0) return null;
        bindingId = binding[0] && binding[0].id ? binding[0].id : undefined;
    } else if (typeof binding === 'object' && binding.id) {
        bindingId = binding.id;
    } else if (typeof binding === 'string') {
        bindingId = binding;
    }

    if (!bindingId) return null;

    try {
        const variable = await figma.variables.getVariableByIdAsync(bindingId);
        return variable ? variable.name : null;
    } catch (e) {
        return null;
    }
}

// ============================================
// PROPERTY VALUE RETRIEVAL
// ============================================

async function getPropertyValue(node: SceneNode, property: string): Promise<PropertyValue> {
    // Check for variable binding first
    const boundVariables = (node as any).boundVariables;

    if (boundVariables) {
        // Direct property binding
        if (boundVariables[property]) {
            const binding = boundVariables[property];
            const variableName = await resolveVariableBinding(binding);
            if (variableName) {
                return {
                    displayValue: variableName,
                    rawValue: (node as any)[property],
                    variableName
                };
            }
        }

        // For layout properties, also check if they're part of a composite binding
        // e.g., paddingLeft, paddingRight, paddingTop, paddingBottom, itemSpacing, counterAxisSpacing
        const layoutProperties = [
            'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
            'itemSpacing', 'counterAxisSpacing',
            'cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius',
            'strokeWeight', 'strokeTopWeight', 'strokeBottomWeight', 'strokeLeftWeight', 'strokeRightWeight',
            'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
            'width', 'height'
        ];

        if (layoutProperties.includes(property) && boundVariables[property]) {
            const binding = boundVariables[property];
            const variableName = await resolveVariableBinding(binding);
            if (variableName) {
                return {
                    displayValue: variableName,
                    rawValue: (node as any)[property],
                    variableName
                };
            }
        }
    }

    // Check for style ID properties and resolve to style names
    const styleIdProperties = ['textStyleId', 'fillStyleId', 'strokeStyleId', 'effectStyleId', 'gridStyleId'];
    if (styleIdProperties.includes(property)) {
        const styleId = (node as any)[property];
        if (styleId && typeof styleId === 'string' && styleId !== '') {
            try {
                const style = await figma.getStyleByIdAsync(styleId);
                if (style) {
                    return {
                        displayValue: style.name,
                        rawValue: styleId
                    };
                }
            } catch (e) {
                // Style not accessible, fall through to raw value
            }
        }
        // Return 'none' if no style is applied
        if (!styleId || styleId === '') {
            return { displayValue: 'none', rawValue: styleId };
        }
    }

    // Get raw value
    const rawValue = (node as any)[property];
    const displayValue = await formatValueForDisplay(property, rawValue);

    return { displayValue, rawValue };
}

// Helper function to resolve variable bindings
async function resolveVariableBinding(binding: any): Promise<string | null> {
    if (!binding) return null;

    let bindingId: string | undefined;

    // Handle array bindings (like fills)
    if (Array.isArray(binding)) {
        bindingId = binding[0] && binding[0].id ? binding[0].id : undefined;
    } else if (typeof binding === 'object' && binding.id) {
        bindingId = binding.id;
    } else if (typeof binding === 'string') {
        bindingId = binding;
    }

    if (bindingId) {
        try {
            const variable = await figma.variables.getVariableByIdAsync(bindingId);
            if (variable) {
                return variable.name;
            }
        } catch (e) {
            // Variable not accessible
        }
    }

    return null;
}

async function formatValueForDisplay(property: string, value: any): Promise<string> {
    if (value === null || value === undefined) {
        return 'none';
    }

    // Handle fills and strokes (paint arrays)
    if ((property === 'fills' || property === 'strokes') && Array.isArray(value)) {
        if (value.length === 0) return 'none';
        return value.map(paint => formatPaint(paint)).join(', ');
    }

    // Handle effects
    if (property === 'effects' && Array.isArray(value)) {
        if (value.length === 0) return 'none';
        return value.map(effect => effect.type).join(', ');
    }

    // Handle text styles
    if (property === 'fontSize' || property === 'fontWeight' || property === 'lineHeight') {
        if (typeof value === 'object' && 'value' in value) {
            return `${value.value}${value.unit === 'PERCENT' ? '%' : 'px'}`;
        }
        return String(value);
    }

    // Handle boolean properties
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }

    // Handle numbers with reasonable precision
    if (typeof value === 'number') {
        return Number.isInteger(value) ? String(value) : value.toFixed(2);
    }

    // Handle strings
    if (typeof value === 'string') {
        // Truncate long text
        return value.length > 50 ? value.substring(0, 47) + '...' : value;
    }

    // Handle objects
    if (typeof value === 'object') {
        return JSON.stringify(value).substring(0, 50);
    }

    return String(value);
}

function formatPaint(paint: Paint): string {
    if (paint.type === 'SOLID') {
        const color = paint.color;
        const r = Math.round(color.r * 255);
        const g = Math.round(color.g * 255);
        const b = Math.round(color.b * 255);
        const hex = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
        return hex.toUpperCase();
    }
    return paint.type;
}

// ============================================
// REVERT LOGIC
// ============================================

async function handleRevert(override: Override): Promise<void> {
    const node = await figma.getNodeByIdAsync(override.nodeId) as SceneNode;
    if (!node) {
        sendError(`Node not found: ${override.nodeId}`);
        return;
    }

    await revertProperty(node, override.property, override.originalRaw, override.originalBindingId);
    sendMessage({ type: 'revert-result', success: true, message: `Reverted ${override.property}` });
}

async function handleRevertAll(overrides: Override[]): Promise<void> {
    let reverted = 0;
    let failed = 0;

    for (const override of overrides) {
        if (override.isLibraryComponent) continue;

        try {
            const node = await figma.getNodeByIdAsync(override.nodeId) as SceneNode;
            if (node) {
                await revertProperty(node, override.property, override.originalRaw, override.originalBindingId);
                reverted++;
            } else {
                failed++;
            }
        } catch (error) {
            failed++;
        }
    }

    sendMessage({
        type: 'revert-result',
        success: true,
        message: `Reverted ${reverted} properties${failed > 0 ? `, ${failed} failed` : ''}`
    });
}

async function revertProperty(node: SceneNode, property: string, value: any, bindingId?: string): Promise<void> {
    // If there's a binding ID, try to rebind the variable
    if (bindingId) {
        try {
            const variable = await figma.variables.getVariableByIdAsync(bindingId);
            if (variable) {
                // Rebind the variable to the property
                (node as any).setBoundVariable(property, variable);
                return;  // Successfully rebound, no need to set raw value
            }
        } catch (e) {
            // If rebinding fails, fall through to set raw value
            console.log(`Could not rebind variable ${bindingId}, setting raw value instead`);
        }
    }

    // No binding ID means original was a raw value (not a variable)
    // First, we need to UNBIND any current variable binding on this property
    try {
        const currentBoundVars = (node as any).boundVariables;
        if (currentBoundVars && currentBoundVars[property]) {
            // Unbind the variable by setting it to null
            (node as any).setBoundVariable(property, null);
        }
    } catch (e) {
        console.log(`Could not unbind variable for ${property}`);
    }

    // Handle "none" case - the original had no value
    // For numeric properties, set to the actual value or 0 if undefined
    let effectiveValue = value;
    if (effectiveValue === undefined || effectiveValue === null) {
        // Default to 0 for numeric properties
        if (BOUND_VARIABLE_PROPERTIES.includes(property)) {
            effectiveValue = 0;
        }
    }

    // Properties that require async setters in dynamic-page mode
    const asyncSetterMap: Record<string, string> = {
        // Style ID setters
        'textStyleId': 'setTextStyleIdAsync',
        'fillStyleId': 'setFillStyleIdAsync',
        'strokeStyleId': 'setStrokeStyleIdAsync',
        'effectStyleId': 'setEffectStyleIdAsync',
        'gridStyleId': 'setGridStyleIdAsync',

        // Fill and stroke setters
        'fills': 'setFillsAsync',
        'strokes': 'setStrokesAsync',

        // Effect setter
        'effects': 'setEffectsAsync',

        // Text node specific setters
        'characters': 'setCharactersAsync',
        'fontName': 'setFontNameAsync',
        'fontSize': 'setFontSizeAsync',
        'fontWeight': 'setFontWeightAsync',
        'textCase': 'setTextCaseAsync',
        'textDecoration': 'setTextDecorationAsync',
        'letterSpacing': 'setLetterSpacingAsync',
        'lineHeight': 'setLineHeightAsync',
        'paragraphIndent': 'setParagraphIndentAsync',
        'paragraphSpacing': 'setParagraphSpacingAsync',
        'textAlignHorizontal': 'setTextAlignHorizontalAsync',
        'textAlignVertical': 'setTextAlignVerticalAsync',

        // Range-based text setters (applied to entire text)
        'hyperlink': 'setHyperlinkAsync',

        // Other async setters
        'vectorPaths': 'setVectorPathsAsync',
        'cornerRadius': 'setCornerRadiusAsync',
        'cornerSmoothing': 'setCornerSmoothingAsync',
        'topLeftRadius': 'setTopLeftRadiusAsync',
        'topRightRadius': 'setTopRightRadiusAsync',
        'bottomLeftRadius': 'setBottomLeftRadiusAsync',
        'bottomRightRadius': 'setBottomRightRadiusAsync',
    };

    // Check if this property has an async setter
    const asyncSetterName = asyncSetterMap[property];

    if (asyncSetterName && typeof (node as any)[asyncSetterName] === 'function') {
        // Handle font loading for text properties before setting
        if (node.type === 'TEXT') {
            const textNode = node as TextNode;

            // Load font before any text property change
            if (property === 'fontName' && effectiveValue) {
                await figma.loadFontAsync(effectiveValue);
            } else if (['fontSize', 'fontWeight', 'textCase', 'textDecoration',
                'letterSpacing', 'lineHeight', 'characters'].includes(property)) {
                // Load current font before modifying text properties
                if (typeof textNode.fontName !== 'symbol') {
                    await figma.loadFontAsync(textNode.fontName);
                }
            }
        }

        // Use async setter
        await (node as any)[asyncSetterName](effectiveValue);
    } else {
        // Handle font loading for text properties that might not have async setters
        if (node.type === 'TEXT') {
            const textNode = node as TextNode;
            if (typeof textNode.fontName !== 'symbol') {
                await figma.loadFontAsync(textNode.fontName);
            }
        }

        // Fallback to direct property assignment
        (node as any)[property] = effectiveValue;
    }
}

// ============================================
// MESSAGING
// ============================================

function sendMessage(msg: PluginMessage): void {
    figma.ui.postMessage(msg);
}

function sendError(message: string): void {
    figma.ui.postMessage({ type: 'error', message });
}

// ============================================
// GO TO NODE
// ============================================

async function handleGoToNode(nodeId: string): Promise<void> {
    const node = await figma.getNodeByIdAsync(nodeId) as SceneNode;
    if (!node) {
        sendError(`Node not found: ${nodeId}`);
        return;
    }

    // Select the node
    figma.currentPage.selection = [node];

    // Zoom to fit the node in view
    figma.viewport.scrollAndZoomIntoView([node]);
}

// ============================================
// DEBUG MODE
// ============================================

async function handleDebug(mode: 'selection' | 'page'): Promise<void> {
    let instances: InstanceNode[] = [];

    if (mode === 'selection') {
        const selection = figma.currentPage.selection;
        if (selection.length === 0) {
            sendMessage({ type: 'no-selection' });
            return;
        }

        for (const node of selection) {
            instances.push(...collectInstances(node));
        }
    } else {
        instances = collectInstances(figma.currentPage);
    }

    if (instances.length === 0) {
        sendMessage({
            type: 'debug-result',
            debugData: { instances: [], totalNodes: 0, totalFields: 0 }
        });
        return;
    }

    const debugData = await collectDebugData(instances);
    sendMessage({ type: 'debug-result', debugData });
}

async function collectDebugData(instances: InstanceNode[]): Promise<DebugData> {
    // Clear cache for fresh scan
    mainCompCache.clear();

    const debugInstances: DebugInstanceData[] = [];
    let totalNodes = 0;
    let totalFields = 0;

    for (const instance of instances) {
        const mainComponent = await instance.getMainComponentAsync();
        const instanceOverrides = instance.overrides;

        if (!instanceOverrides) continue;

        const nodeOverrides: DebugNodeOverride[] = [];

        for (const override of instanceOverrides) {
            const node = await figma.getNodeByIdAsync(override.id) as SceneNode;

            // Get values for each overridden field from instance
            const fieldsWithValues: { field: string; value: string }[] = [];
            for (const field of override.overriddenFields) {
                let value = 'unknown';
                if (node) {
                    try {
                        const propValue = await getPropertyValue(node, field);
                        value = propValue.displayValue;
                    } catch (e) {
                        value = String((node as any)[field] || 'error');
                    }
                }
                fieldsWithValues.push({ field, value });
            }

            // Find corresponding main component node and get its values
            let mainNodeId: string | null = null;
            let mainNodeName: string | null = null;
            const mainNodeFields: { field: string; value: string }[] = [];

            if (node && mainComponent) {
                const mainNode = await findCorrespondingNode(node, instance, mainComponent);
                if (mainNode) {
                    mainNodeId = mainNode.id;
                    mainNodeName = mainNode.name;

                    // Get original values from main component
                    for (const field of override.overriddenFields) {
                        let value = 'unknown';
                        try {
                            const propValue = await getPropertyValue(mainNode, field);
                            value = propValue.displayValue;
                        } catch (e) {
                            value = String((mainNode as any)[field] || 'error');
                        }
                        mainNodeFields.push({ field, value });
                    }
                }
            }

            nodeOverrides.push({
                nodeId: override.id,
                nodeName: node ? node.name : 'Unknown',
                nodeType: node ? node.type : 'Unknown',
                overriddenFields: fieldsWithValues,
                mainNodeId,
                mainNodeName,
                mainNodeFields
            });

            totalNodes++;
            totalFields += override.overriddenFields.length;
        }

        debugInstances.push({
            instanceId: instance.id,
            instanceName: instance.name,
            mainComponentName: mainComponent ? mainComponent.name : 'Unknown',
            isLibrary: mainComponent ? mainComponent.remote : false,
            rawOverrides: nodeOverrides
        });
    }

    return {
        instances: debugInstances,
        totalNodes,
        totalFields
    };
}
