#import "KeyboardInput.h"
@interface BerrryKeyboardInput ()
@property(nonatomic,strong) UIView *shortcutBar;
@property(nonatomic,strong) UIButton *controlButton;
@property(nonatomic) BOOL controlLatched;
@property(nonatomic,strong) UILabel *compositionLabel;
@property(nonatomic,strong) UIView *compositionBar;
@property(nonatomic) NSUInteger compositionMutationDepth;
@property(nonatomic,copy) NSArray<UIButton *> *symbolButtons;
@property(nonatomic,copy) NSArray<UIView *> *fixedButtons;
@property(nonatomic,copy) NSString *joystickDirection;
@property(nonatomic,strong) NSTimer *joystickTimer;
@property(nonatomic,strong) UIImpactFeedbackGenerator *joystickHaptic;
@end
// The accessory bar reports its layout so edit keys can be fitted to width.
@interface BerrryKeyBar : UIView
@property(nonatomic,copy) void (^onLayout)(void);
@end
@implementation BerrryKeyBar
- (void)layoutSubviews { [super layoutSubviews]; if (self.onLayout) self.onLayout(); }
@end
@implementation BerrryKeyboardInput
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.clearColor;
        self.textColor = UIColor.clearColor;
        self.tintColor = UIColor.clearColor;
        self.scrollEnabled = NO;
        // Widget undo/clipboard actions live in our Edit menu. UIKit's default
        // assistant buttons would operate on the temporary composition buffer.
        self.inputAssistantItem.leadingBarButtonGroups = @[];
        self.inputAssistantItem.trailingBarButtonGroups = @[];
        self.autocorrectionType = UITextAutocorrectionTypeNo;
        self.autocapitalizationType = UITextAutocapitalizationTypeNone;
        self.accessibilityIdentifier = @"native_keyboard_input";
        __weak typeof(self) weakSelf = self;
        // Same keys, order and labels as the Android bar
        // (VibeNativeActivity.createKeyboardAccessory).
        UIStackView *bar = [[UIStackView alloc] initWithFrame:CGRectMake(0,0,320,44)];
        bar.axis = UILayoutConstraintAxisHorizontal; bar.spacing = 4;
        bar.backgroundColor = UIColor.systemBackgroundColor;
        NSArray *titles = @[@"Esc",@"Tab",@"\u21e4",@"Ctrl"];
        NSArray *keys = @[@"Escape",@"Tab",@"BackTab",@"Control"];
        for (NSUInteger i=0;i<titles.count;i++) {
            UIButton *button = [self barButton:titles[i] identifier:keys[i]];
            button.tag = i;
            [button addTarget:self action:@selector(shortcut:) forControlEvents:UIControlEventTouchUpInside];
            [bar addArrangedSubview:button];
            if (i == 3) self.controlButton = button;
        }
        // One drag key for arrows: direction = drag direction, held = repeat.
        UIButton *joystick = [self barButton:@"\u2725" identifier:@"Joystick"];
        UILongPressGestureRecognizer *drag = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(joystick:)];
        drag.minimumPressDuration = 0; drag.allowableMovement = CGFLOAT_MAX;
        [joystick addGestureRecognizer:drag];
        NSMutableArray *arrowActions = [NSMutableArray new];
        for (NSString *arrow in @[@"ArrowLeft",@"ArrowRight",@"ArrowUp",@"ArrowDown"]) {
            [arrowActions addObject:[[UIAccessibilityCustomAction alloc] initWithName:arrow actionHandler:^BOOL(UIAccessibilityCustomAction *action) {
                if (weakSelf.keyHandler) weakSelf.keyHandler(arrow, @"");
                return YES;
            }]];
        }
        joystick.accessibilityCustomActions = arrowActions;
        [bar addArrangedSubview:joystick];
        // Symbols that sit behind the 123/#+= pages, in priority order: as many
        // as fit go on the bar (fitSymbolButtons). Edit commands live in ⋯.
        NSMutableArray *symbolButtons = [NSMutableArray new];
        for (NSString *symbol in @[@"/",@"|",@"~",@"-",@"$",@"`",@">",@"*",@"&",@";",@"\\",@"\"",@"'"]) {
            UIButton *button = [self barButton:symbol identifier:[@"sym_" stringByAppendingString:symbol]];
            [button addAction:[UIAction actionWithHandler:^(UIAction *action) {
                [weakSelf unmarkText];
                [weakSelf emitCommittedText:symbol];
            }] forControlEvents:UIControlEventTouchUpInside];
            [bar addArrangedSubview:button];
            [symbolButtons addObject:button];
        }
        self.symbolButtons = symbolButtons;
        NSArray *labels = @[@"Undo", @"Redo", @"Select All", @"Copy", @"Cut", @"Paste"];
        NSArray *commands = @[@"undo", @"redo", @"selectall", @"copy", @"cut", @"paste"];
        NSMutableArray *actions = [NSMutableArray new];
        for (NSUInteger i=0;i<labels.count;i++) {
            NSString *command = commands[i];
            [actions addObject:[UIAction actionWithTitle:labels[i] image:nil identifier:nil handler:^(UIAction *action) {
                [weakSelf sendEditingCommand:command];
            }]];
        }
        UIView *spacer = [UIView new];
        [spacer setContentHuggingPriority:UILayoutPriorityDefaultLow - 1 forAxis:UILayoutConstraintAxisHorizontal];
        [spacer setContentCompressionResistancePriority:UILayoutPriorityDefaultLow - 1 forAxis:UILayoutConstraintAxisHorizontal];
        [bar addArrangedSubview:spacer];
        UIButton *edit = [self barButton:@"\u22ef" identifier:@"Edit"];
        edit.menu = [UIMenu menuWithTitle:@"" children:actions];
        edit.showsMenuAsPrimaryAction = YES;
        [bar addArrangedSubview:edit];
        NSMutableArray *fixed = [@[bar.arrangedSubviews[0], bar.arrangedSubviews[1], bar.arrangedSubviews[2], bar.arrangedSubviews[3], joystick, edit] mutableCopy];
        // The iPad keyboard has its own hide key; the iPhone's does not.
        if (UIDevice.currentDevice.userInterfaceIdiom != UIUserInterfaceIdiomPad) {
            UIButton *hide = [self barButton:@"\u2328\u2304" identifier:@"Hide"];
            [hide addAction:[UIAction actionWithHandler:^(UIAction *action) {
                if (weakSelf.keyHandler) weakSelf.keyHandler(@"hide", @"");
                [weakSelf resignFirstResponder];
            }] forControlEvents:UIControlEventTouchUpInside];
            [bar addArrangedSubview:hide];
            [fixed addObject:hide];
        }
        self.fixedButtons = fixed;
        if (UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad) {
            [self useAssistantBar:fixed symbols:symbolButtons edit:edit];
            return self;
        }
        BerrryKeyBar *accessory = [[BerrryKeyBar alloc] initWithFrame:CGRectMake(0,0,320,68)];
        accessory.backgroundColor = UIColor.systemBackgroundColor;
        accessory.onLayout = ^{ [weakSelf fitSymbolButtons]; };
        self.compositionLabel = [[UILabel alloc] initWithFrame:CGRectMake(8,0,304,24)];
        self.compositionLabel.autoresizingMask = UIViewAutoresizingFlexibleWidth;
        self.compositionLabel.font = [UIFont systemFontOfSize:17];
        self.compositionLabel.accessibilityIdentifier = @"native_composition";
        [accessory addSubview:self.compositionLabel];
        bar.frame = CGRectMake(4,24,312,44);
        bar.autoresizingMask = UIViewAutoresizingFlexibleWidth;
        [accessory addSubview:bar];
        self.shortcutBar = accessory;
    }
    return self;
}
// The iPad keyboard has a shortcut bar of its own (UIKit's undo/redo/paste
// when left alone). Our keys go there instead of a second bar on top, in the
// keyboard's colours: Esc Tab ⇤ Ctrl ✥ on the left, symbols and ⋯ on the
// right. When the symbols do not fit UIKit folds them into one #+= key that
// opens them as a menu. The composition (marked text) gets a strip of its own
// only while there is one.
- (void)useAssistantBar:(NSArray<UIView *> *)fixed symbols:(NSArray<UIButton *> *)symbols edit:(UIButton *)edit {
    __weak typeof(self) weakSelf = self;
    // Every key is our own button with a fixed width: in this bar a word
    // is cut to "E…", so the named keys are SF Symbols, as UIKit's are.
    NSArray *titles = @[@"escape",@"arrow.right.to.line",@"arrow.left.to.line",@"control"];
    // Ctrl and ✥ also draw a state (latched, held) on a key-like background.
    UIBarButtonItem *(^own)(UIButton *, CGFloat) = ^UIBarButtonItem *(UIButton *button, CGFloat w) {
        button.tintColor = UIColor.labelColor;
        button.layer.cornerRadius = 8;
        button.translatesAutoresizingMaskIntoConstraints = NO;
        [button.widthAnchor constraintEqualToConstant:w].active = YES;
        [button.heightAnchor constraintEqualToConstant:40].active = YES;
        return [[UIBarButtonItem alloc] initWithCustomView:button];
    };
    // Esc ⇤ Ctrl: the init's buttons (tags 0-3, shortcut:), as one-size
    // symbols in fixed slots so none of them is drawn smaller than another.
    NSMutableArray *left = [NSMutableArray new];
    UIImageSymbolConfiguration *big = [UIImageSymbolConfiguration configurationWithPointSize:20 weight:UIImageSymbolWeightMedium];
    // One look for every key: our own 52 pt button with an SF Symbol at
    // 20 pt medium (text keys: 22 pt medium), no text-key padding (it left
    // the icon a sliver and stretched it), drawn at its own aspect.
    UIButton *(^icon)(UIButton *, NSString *, NSString *) = ^UIButton *(UIButton *button, NSString *symbol, NSString *label) {
        [button setTitle:nil forState:UIControlStateNormal];
        [button setImage:[UIImage systemImageNamed:symbol withConfiguration:big] forState:UIControlStateNormal];
        button.contentEdgeInsets = UIEdgeInsetsZero;
        button.imageView.contentMode = UIViewContentModeScaleAspectFit;
        button.accessibilityLabel = label;
        return button;
    };
    for (NSUInteger i = 0; i < 4; i++) {
        if (i == 1) continue;   // Tab: the iPad keyboard has its own key
        [left addObject:own(icon((UIButton *)fixed[i], titles[i], @[@"Escape", @"Tab", @"Shift-Tab", @"Control"][i]), 52)];
    }
    for (UIView *view in fixed)
        if ([view.accessibilityIdentifier isEqual:@"native_key_Joystick"])
        {   // ✥ reads better here than SF's dpad
            ((UIButton *)view).titleLabel.font = [UIFont systemFontOfSize:26];
            [left addObject:own((UIButton *)view, 96)];
        }
    // Each side of the bar has about 310 pt on a 820 pt iPad; past that UIKit
    // shrinks the whole side. Left: 3 x 52 + 96 = 252 pt; right: / # ⋯ 3 x 52.
    NSMutableArray *menu = [NSMutableArray new];
    UIButton *slash = symbols.firstObject;
    slash.titleLabel.font = [UIFont systemFontOfSize:22 weight:UIFontWeightMedium];
    slash.contentEdgeInsets = UIEdgeInsetsZero;
    for (UIButton *button in symbols) {
        if (button == slash) continue;
        NSString *symbol = [button titleForState:UIControlStateNormal];
        [menu addObject:[UIAction actionWithTitle:symbol image:nil identifier:nil handler:^(UIAction *action) {
            [weakSelf unmarkText];
            [weakSelf emitCommittedText:symbol];
        }]];
    }
    // the # key types # too (shell comments), first in its own menu
    [menu insertObject:[UIAction actionWithTitle:@"#" image:nil identifier:nil handler:^(UIAction *action) {
        [weakSelf unmarkText];
        [weakSelf emitCommittedText:@"#"];
    }] atIndex:0];
    UIButton *more = [self barButton:@"#" identifier:@"Symbols"];
    more.menu = [UIMenu menuWithTitle:@"" children:menu];
    more.showsMenuAsPrimaryAction = YES;
    self.inputAssistantItem.leadingBarButtonGroups = @[[[UIBarButtonItemGroup alloc] initWithBarButtonItems:left representativeItem:nil]];
    self.inputAssistantItem.trailingBarButtonGroups = @[[[UIBarButtonItemGroup alloc] initWithBarButtonItems:@[
        own(slash, 52), own(icon(more, @"number", @"More symbols"), 52), own(icon(edit, @"ellipsis", @"Edit"), 52)] representativeItem:nil]];
    self.compositionBar = [[UIView alloc] initWithFrame:CGRectMake(0,0,320,28)];
    self.compositionBar.backgroundColor = UIColor.secondarySystemBackgroundColor;
    self.compositionLabel = [[UILabel alloc] initWithFrame:CGRectMake(12,2,296,24)];
    self.compositionLabel.autoresizingMask = UIViewAutoresizingFlexibleWidth;
    self.compositionLabel.font = [UIFont systemFontOfSize:17];
    self.compositionLabel.accessibilityIdentifier = @"native_composition";
    [self.compositionBar addSubview:self.compositionLabel];
}
- (UIView *)inputAccessoryView {
    if (self.compositionBar) return self.compositionLabel.text.length ? self.compositionBar : nil;
    return self.shortcutBar;
}
// iPad: show or drop the composition strip when the composition starts or ends.
- (void)setComposition:(NSString *)text {
    BOOL was = self.compositionLabel.text.length > 0;
    self.compositionLabel.text = text;
    if (self.compositionBar && was != (text.length > 0) && self.isFirstResponder) [self reloadInputViews];
}
- (UIButton *)barButton:(NSString *)title identifier:(NSString *)identifier {
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    [button setTitle:title forState:UIControlStateNormal];
    button.titleLabel.font = [UIFont systemFontOfSize:17];
    button.contentEdgeInsets = UIEdgeInsetsMake(0, 8, 0, 8);
    button.accessibilityIdentifier = [@"native_key_" stringByAppendingString:identifier];
    // Single-character keys may be as narrow as a keyboard key.
    [button.widthAnchor constraintGreaterThanOrEqualToConstant:title.length == 1 ? 36 : 44].active = YES;
    [button setContentHuggingPriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    return button;
}
// Show symbol keys in priority order while they fit beside the fixed keys.
- (void)fitSymbolButtons {
    UIView *bar = self.fixedButtons.firstObject.superview;
    if (![bar isKindOfClass:UIStackView.class]) return;   // iPad: UIKit's bar folds them
    CGFloat spacing = ((UIStackView *)bar).spacing, left = bar.bounds.size.width;
    for (UIView *view in self.fixedButtons) left -= [view systemLayoutSizeFittingSize:UILayoutFittingCompressedSize].width + spacing;
    BOOL room = YES;
    for (UIButton *button in self.symbolButtons) {
        CGFloat w = [button systemLayoutSizeFittingSize:UILayoutFittingCompressedSize].width + spacing;
        room = room && w <= left;
        if (room) left -= w;
        if (button.hidden == room) button.hidden = !room;
    }
}
// The drag key shows the held direction as an arrow, ✥ at rest.
- (void)showJoystick:(UIButton *)view direction:(NSString *)direction {
    NSDictionary *glyph = @{@"ArrowLeft":@"\u2190", @"ArrowRight":@"\u2192", @"ArrowUp":@"\u2191", @"ArrowDown":@"\u2193"};
    [view setTitle:direction ? glyph[direction] : @"\u2725" forState:UIControlStateNormal];
}
- (void)joystick:(UILongPressGestureRecognizer *)gesture {
    UIButton *view = (UIButton *)gesture.view;
    // Held: a pressed-key background, and the glyph shows the direction.
    if (gesture.state == UIGestureRecognizerStateBegan) {
        self.joystickDirection = nil;
        view.backgroundColor = UIColor.systemGray3Color;
        if (!self.joystickHaptic) self.joystickHaptic = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
        [self.joystickHaptic prepare];
        return;
    }
    if (gesture.state != UIGestureRecognizerStateChanged) {
        [self.joystickTimer invalidate]; self.joystickTimer = nil;
        self.joystickDirection = nil;
        view.backgroundColor = UIColor.clearColor;
        [self showJoystick:view direction:nil];
        return;
    }
    CGPoint p = [gesture locationInView:view];
    CGFloat dx = p.x - view.bounds.size.width / 2, dy = p.y - view.bounds.size.height / 2;
    NSString *direction = nil;
    if (MAX(fabs(dx), fabs(dy)) > 8)
        direction = fabs(dx) > fabs(dy) ? (dx < 0 ? @"ArrowLeft" : @"ArrowRight") : (dy < 0 ? @"ArrowUp" : @"ArrowDown");
    if ([direction isEqual:self.joystickDirection] || (!direction && !self.joystickDirection)) return;
    self.joystickDirection = direction;
    [self.joystickTimer invalidate]; self.joystickTimer = nil;
    [self showJoystick:view direction:direction];
    if (!direction) return;
    [self.joystickHaptic impactOccurred];
    [self unmarkText];
    if (self.keyHandler) self.keyHandler(direction, @"");
    // Same cadence as Android: 300ms before repeating, then every 120ms.
    __weak typeof(self) weak = self;
    self.joystickTimer = [NSTimer scheduledTimerWithTimeInterval:0.3 repeats:NO block:^(NSTimer *t) {
        weak.joystickTimer = [NSTimer scheduledTimerWithTimeInterval:0.12 repeats:YES block:^(NSTimer *r) {
            if (weak.joystickDirection && weak.keyHandler) weak.keyHandler(weak.joystickDirection, @"");
        }];
    }];
}
- (void)shortcut:(UIButton *)button { [self shortcutTag:button.tag]; }
- (void)shortcutTag:(NSInteger)tag {
    if (tag == 0 && self.markedTextRange) { [self cancelComposition]; return; }
    [self unmarkText];
    if (tag == 3) { [self latchControl:!self.controlLatched]; return; }
    NSArray *keys = @[@"Escape",@"Tab",@"BackTab"];
    if (self.keyHandler) self.keyHandler(keys[tag], @"");
}
- (void)latchControl:(BOOL)on {
    self.controlLatched = on;
    if (self.compositionBar) {
        // iPad: a latched Ctrl is an inverted key, as shift shows caps lock
        self.controlButton.backgroundColor = on ? UIColor.labelColor : UIColor.clearColor;
        self.controlButton.tintColor = on ? UIColor.systemBackgroundColor : UIColor.labelColor;
    } else [self.controlButton setTitle:on ? @"Ctrl\u2022" : @"Ctrl" forState:UIControlStateNormal];
}
- (BOOL)resignFirstResponder {
    [self cancelComposition];
    [self latchControl:NO];
    return [super resignFirstResponder];
}
+ (NSString *)specialKeyForCode:(UIKeyboardHIDUsage)code characters:(NSString *)characters modifiers:(UIKeyModifierFlags)modifiers {
    if ((modifiers & UIKeyModifierCommand) && characters.length == 1) {
        if ([characters.lowercaseString isEqual:@"z"]) return (modifiers & UIKeyModifierShift) ? @"redo" : @"undo";
        NSDictionary *commands = @{@"a":@"selectall", @"c":@"copy", @"x":@"cut", @"v":@"paste"};
        NSString *command = commands[characters.lowercaseString];
        if (command) return command;
    }
    if ((modifiers & UIKeyModifierControl) && characters.length == 1) {
        unichar letter = [characters.lowercaseString characterAtIndex:0];
        if (letter >= 'a' && letter <= 'z') return [@"ctrl-" stringByAppendingString:characters.lowercaseString];
    }
    if (modifiers & UIKeyModifierShift) {
        switch (code) {
            case UIKeyboardHIDUsageKeyboardTab: return @"BackTab";
            case UIKeyboardHIDUsageKeyboardUpArrow: return @"selectup";
            case UIKeyboardHIDUsageKeyboardDownArrow: return @"selectdown";
            case UIKeyboardHIDUsageKeyboardLeftArrow: return @"selectleft";
            case UIKeyboardHIDUsageKeyboardRightArrow: return @"selectright";
            case UIKeyboardHIDUsageKeyboardHome: return @"selecthome";
            case UIKeyboardHIDUsageKeyboardEnd: return @"selectend";
            default: break;
        }
    }
    switch (code) {
        case UIKeyboardHIDUsageKeyboardEscape: return @"Escape";
        case UIKeyboardHIDUsageKeyboardReturnOrEnter: return @"Enter";
        case UIKeyboardHIDUsageKeypadEnter: return @"Enter";
        case UIKeyboardHIDUsageKeyboardDeleteOrBackspace: return @"Backspace";
        case UIKeyboardHIDUsageKeyboardDeleteForward: return @"delete";
        case UIKeyboardHIDUsageKeyboardTab: return @"Tab";
        case UIKeyboardHIDUsageKeyboardLeftArrow: return @"ArrowLeft";
        case UIKeyboardHIDUsageKeyboardRightArrow: return @"ArrowRight";
        case UIKeyboardHIDUsageKeyboardUpArrow: return @"ArrowUp";
        case UIKeyboardHIDUsageKeyboardDownArrow: return @"ArrowDown";
        case UIKeyboardHIDUsageKeyboardHome: return @"home";
        case UIKeyboardHIDUsageKeyboardEnd: return @"end";
        case UIKeyboardHIDUsageKeyboardPageUp: return @"pageup";
        case UIKeyboardHIDUsageKeyboardPageDown: return @"pagedown";
        default: return nil;
    }
}
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    if (self.markedTextRange) { [super pressesBegan:presses withEvent:event]; return; }
    NSMutableSet *unhandled = [presses mutableCopy];
    for (UIPress *press in presses) {
        UIKey *key = press.key;
        if (!key) continue;
        NSString *name = [self.class specialKeyForCode:key.keyCode characters:key.charactersIgnoringModifiers modifiers:key.modifierFlags];
        if (name && self.keyHandler) {
            self.keyHandler(name, @"");
            [unhandled removeObject:press];
        }
    }
    if (unhandled.count) [super pressesBegan:unhandled withEvent:event];
}
- (BOOL)canPerformAction:(SEL)action withSender:(id)sender {
    if (action == @selector(copy:) || action == @selector(cut:) || action == @selector(paste:) || action == @selector(selectAll:)) return self.keyHandler != nil;
    return [super canPerformAction:action withSender:sender];
}
- (void)sendEditingCommand:(NSString *)command {
    [self unmarkText];
    if (self.keyHandler) self.keyHandler(command, @"");
}
- (void)copy:(id)sender { [self sendEditingCommand:@"copy"]; }
- (void)cut:(id)sender { [self sendEditingCommand:@"cut"]; }
- (void)paste:(id)sender { [self sendEditingCommand:@"paste"]; }
- (void)selectAll:(id)sender { [self sendEditingCommand:@"selectall"]; }
- (BOOL)canBecomeFirstResponder { return YES; }
- (BOOL)hasText { return YES; } // Text lives in the widget, including after reopening.
- (void)emitCommittedText:(NSString *)text {
    if (!self.keyHandler) return;
    [text enumerateSubstringsInRange:NSMakeRange(0,text.length) options:NSStringEnumerationByComposedCharacterSequences usingBlock:^(NSString *part, NSRange range, NSRange enclosing, BOOL *stop) {
        if (self.controlLatched) {
            [self latchControl:NO];
            self.keyHandler([@"ctrl-" stringByAppendingString:part.lowercaseString], @"");
        }
        else if ([part isEqual:@"\n"] || [part isEqual:@"\r"] || [part isEqual:@"\r\n"]) self.keyHandler(@"Enter", @"");
        else if (self.keyHandler) self.keyHandler(part, part);
    }];
}
// The native buffer contains only the current composition. Widget text stays
// in the widget: do not replay it or expose it to UIKit as an editable mirror.
- (void)finishCompositionMutation {
    if (self.compositionMutationDepth) return;
    [self setComposition:self.markedTextRange ? self.text : @""];
    if (!self.markedTextRange && self.text.length) {
        NSString *committed = [self.text copy];
        self.compositionMutationDepth++;
        self.text = @"";
        self.compositionMutationDepth--;
        [self emitCommittedText:committed];
    }
}
- (void)cancelComposition {
    self.compositionMutationDepth++;
    self.text = @"";
    [super unmarkText];
    self.compositionMutationDepth--;
    [self setComposition:@""];
}
- (void)setMarkedText:(NSString *)text selectedRange:(NSRange)range {
    self.compositionMutationDepth++;
    [super setMarkedText:text selectedRange:range];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)setAttributedMarkedText:(NSAttributedString *)text selectedRange:(NSRange)range {
    [self setMarkedText:text.string selectedRange:range];
}
- (void)unmarkText {
    self.compositionMutationDepth++;
    [super unmarkText];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)replaceRange:(UITextRange *)range withText:(NSString *)text {
    self.compositionMutationDepth++;
    [super replaceRange:range withText:text];
    self.compositionMutationDepth--;
    [self finishCompositionMutation];
}
- (void)insertText:(NSString *)text {
    if (self.markedTextRange || self.compositionMutationDepth) {
        self.compositionMutationDepth++;
        [super insertText:text];
        self.compositionMutationDepth--;
        [self finishCompositionMutation];
    } else [self emitCommittedText:text];
}
- (void)deleteBackward {
    if (self.markedTextRange || self.compositionMutationDepth) {
        self.compositionMutationDepth++;
        [super deleteBackward];
        self.compositionMutationDepth--;
        [self finishCompositionMutation];
    } else if (self.keyHandler) self.keyHandler(@"Backspace", @"");
}
- (void)showMode:(NSString *)mode {
    UIKeyboardType type = UIKeyboardTypeDefault;
    if ([mode isEqual:@"number"] || [mode isEqual:@"numeric"]) type = UIKeyboardTypeNumbersAndPunctuation;
    else if ([mode isEqual:@"email"]) type = UIKeyboardTypeEmailAddress;
    else if ([mode isEqual:@"url"]) type = UIKeyboardTypeURL;
    else if ([mode isEqual:@"phone"]) type = UIKeyboardTypePhonePad;
    // "prose" (agent prompt, notes, todo; Android's prose mode, issue #2):
    // the default keyboard with sentence caps. Dictation is on in every mode
    // here. Autocorrect stays off: its replacements would rewrite the
    // composition buffer behind text the widget already received.
    UITextAutocapitalizationType caps = [mode isEqual:@"prose"]
        ? UITextAutocapitalizationTypeSentences : UITextAutocapitalizationTypeNone;
    BOOL reload = NO;
    if (caps != self.autocapitalizationType) { self.autocapitalizationType = caps; reload = YES; }
    if (type != self.keyboardType) { self.keyboardType = type; reload = YES; }
    if (reload && self.isFirstResponder) [self reloadInputViews];
    if (!self.isFirstResponder) [self becomeFirstResponder];
}
@end
