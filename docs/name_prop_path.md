# Component Property Path Tracking for Nested Instance Matching

## The Problem

When designers change `componentProperties` on nested instances (e.g., `type=multi` → `type=single`), the internal node structure changes. The current matching by node name alone fails because different component property values expose different child nodes.

---

## Proposed Approach: Component Property Path Tracking ⭐

### Concept

Track the **full component property path** from the selected instance down to each nested instance. Use this path to navigate to the **exact same node** in the main component by following the same property context.

### How It Works

**Step 1: Build the Property Path for Instance Node**
```
Instance: Menu (selected)
└── Item 1 [type=single, showDivider=false]  ← nested instance with props
    └── prefix [node we're checking]

Property Path: ["Item 1:type=single", "prefix"]
```

**Step 2: Navigate Main Component Using Same Path**
```
Main Component: Menu
└── Item 1 [default: type=multi]  ← BUT we need type=single variant!
    └── Navigate to variant where type=single
        └── Find "prefix" node
```

**Step 3: Compare Nodes at Same Property Context**
- Now comparing `prefix` (instance) with `prefix` (main component @ type=single)
- Both nodes exist and are comparable

---

## Scalability Analysis

### ✅ Handles Deep Nesting
```
Menu → MenuGroup → MenuItem[type=single] → IconSlot → CustomIcon
```
Each level's component properties are tracked, allowing accurate navigation.

### ✅ Handles Multiple Property Changes
```
MenuItem[type=single, size=compact, showIcon=true]
```
All property values are captured and used for matching.

### ⚠️ Complexity: Variant Resolution
We need to resolve which variant of a nested component matches the property values. This requires:
- Getting the component set from the nested instance's main component
- Finding the variant that matches the property values
- Navigating into that variant's children

### ⚠️ Edge Case: Non-Existent Variants
If a property combination doesn't exist in the main component, we can't find the corresponding node. This is actually correct behavior - it means the override is impossible to revert.

---

## Implementation Plan

### 1. New Data Structure: `PropertyPath`
```typescript
interface PropertyPathSegment {
  instanceId: string;
  instanceName: string;
  componentProperties: Record<string, any>;
}

type PropertyPath = PropertyPathSegment[];
```

### 2. New Function: `buildPropertyPath(node, rootInstance)`
```typescript
function buildPropertyPath(node: SceneNode, rootInstance: InstanceNode): PropertyPath {
  const path: PropertyPath = [];
  let current = node.parent;
  
  while (current && current.id !== rootInstance.id) {
    if (current.type === 'INSTANCE') {
      path.unshift({
        instanceId: current.id,
        instanceName: current.name,
        componentProperties: current.componentProperties
      });
    }
    current = current.parent;
  }
  
  return path;
}
```

### 3. New Function: `findNodeByPropertyPath(mainComponent, path, targetNodeName)`
```typescript
async function findNodeByPropertyPath(
  mainComponent: ComponentNode,
  path: PropertyPath,
  targetNodeName: string
): Promise<SceneNode | null> {
  let currentNode: BaseNode = mainComponent;
  
  for (const segment of path) {
    // Find the nested instance in current node
    const nestedInstance = findChildInstanceByName(currentNode, segment.instanceName);
    if (!nestedInstance) return null;
    
    // Get the main component of this nested instance
    const nestedMainComponent = await nestedInstance.getMainComponentAsync();
    if (!nestedMainComponent) return null;
    
    // Find the variant matching the component properties
    const variant = await findMatchingVariant(
      nestedMainComponent, 
      segment.componentProperties
    );
    currentNode = variant || nestedMainComponent;
  }
  
  // Now find the target node by name within the final context
  return findChildByName(currentNode, targetNodeName);
}
```

### 4. Helper: `findMatchingVariant(component, properties)`
```typescript
async function findMatchingVariant(
  component: ComponentNode,
  properties: Record<string, any>
): Promise<ComponentNode | null> {
  // Get parent component set
  const parent = component.parent;
  if (parent?.type !== 'COMPONENT_SET') return component;
  
  // Find variant matching properties
  for (const child of parent.children) {
    if (child.type === 'COMPONENT') {
      const matches = Object.entries(properties).every(
        ([key, val]) => child.variantProperties?.[key] === val.value
      );
      if (matches) return child;
    }
  }
  
  return null;
}
```

---

## Scalability Assessment

| Scenario | Supported? | Notes |
|----------|------------|-------|
| 2-3 levels of nesting | ✅ Yes | Common case, fully supported |
| 5+ levels of nesting | ✅ Yes | Same algorithm, just more iterations |
| Multiple component properties | ✅ Yes | All properties tracked in path |
| Component sets with variants | ✅ Yes | Variant resolution handles this |
| Multi-dimensional variants | ✅ Yes | All variant properties matched |
| Components without variants | ✅ Yes | Falls back to direct component |
| Missing variants | ⚠️ Graceful | Returns null, skip comparison |

---

## Trade-offs

### Pros
- **Accurate matching**: Finds the exact same node in the same property context
- **Scalable**: Works for any nesting depth
- **Correct behavior**: Only compares comparable nodes
- **Enables accurate revert**: Can revert to the right original value

### Cons
- **More API calls**: Need to resolve variants at each nesting level
- **Performance**: May be slower for deeply nested structures
- **Complexity**: More code to maintain

### Mitigation
- Cache resolved variants during a scan session
- Early exit when path segment can't be resolved

---

## Recommendation

This approach is **robust and scalable**. The implementation complexity is manageable, and it solves the core problem of matching nodes across different component property contexts.

### Next Steps
1. Implement `buildPropertyPath`
2. Implement `findNodeByPropertyPath` with variant resolution
3. Update `findCorrespondingNode` to use property path matching
4. Add caching for variant lookups
5. Test with deeply nested components
