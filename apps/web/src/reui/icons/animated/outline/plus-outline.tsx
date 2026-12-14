"use client";

import { cn } from "cn";
import type { HTMLMotionProps, Variants } from "motion/react";
import { motion, useAnimation } from "motion/react";
import { forwardRef, useCallback, useImperativeHandle, useRef } from "react";

export interface PlusOutlineIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface PlusOutlineIconProps extends HTMLMotionProps<"div"> {}

const PATH_VARIANTS: Variants = {
  normal: {
    rotate: 0,
    transition: { duration: 0.26, ease: "easeOut" },
  },
  animate: {
    rotate: [0, 90, 0],
    transition: {
      duration: 0.46,
      ease: "easeInOut",
      times: [0, 0.58, 1],
    },
  },
};

const PlusOutlineIcon = forwardRef<PlusOutlineIconHandle, PlusOutlineIconProps>(
  ({ onMouseEnter, onMouseLeave, className, ...props }, ref) => {
    const controls = useAnimation();
    const isControlledRef = useRef<boolean>(false);

    useImperativeHandle(ref, () => {
      isControlledRef.current = true;
      return {
        startAnimation: () => controls.start("animate"),
        // Each hover runs one complete cycle and returns to rest on its own.
        stopAnimation: () => {
          // Each hover runs one complete cycle and returns to rest on its own.
        },
      };
    });

    const handleMouseEnter = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (isControlledRef.current) {
          onMouseEnter?.(e);
        } else {
          controls.start("animate");
        }
      },
      [controls, onMouseEnter]
    );

    const handleMouseLeave = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (isControlledRef.current) {
          onMouseLeave?.(e);
        } else {
          // no reset on leave; the in-flight cycle completes on its own
        }
      },
      [onMouseLeave]
    );

    return (
      <motion.div
        className={cn(className)}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        {...props}
      >
        <svg
          aria-hidden="true"
          fill="none"
          height="100%"
          overflow="visible"
          viewBox="0 0 24 24"
          width="100%"
          xmlns="http://www.w3.org/2000/svg"
        >
          <motion.path
            animate={controls}
            d="M 20.8 9.311H 14.689V 3.2C 14.686 2.747 14.505 2.314 14.185 1.992C 13.864 1.672 13.43 1.492 12.978 1.489H 11.022C 10.569 1.489 10.133 1.669 9.813 1.99C 9.492 2.311 9.311 2.746 9.311 3.2V 9.311H 3.2C 2.746 9.311 2.311 9.492 1.99 9.813C 1.669 10.133 1.489 10.569 1.489 11.022V 12.978C 1.489 13.202 1.533 13.425 1.619 13.633C 1.705 13.84 1.831 14.029 1.99 14.188C 2.149 14.347 2.337 14.473 2.545 14.559C 2.753 14.645 2.976 14.689 3.2 14.689H 9.311V 20.8C 9.311 21.254 9.492 21.689 9.813 22.01C 10.133 22.331 10.569 22.511 11.022 22.511H 12.978C 13.202 22.511 13.425 22.467 13.633 22.381C 13.84 22.295 14.029 22.169 14.188 22.01C 14.347 21.851 14.473 21.663 14.559 21.455C 14.645 21.247 14.689 21.025 14.689 20.8V 14.689H 20.8C 21.025 14.689 21.247 14.645 21.455 14.559C 21.663 14.473 21.851 14.347 22.01 14.188C 22.169 14.029 22.295 13.84 22.381 13.633C 22.467 13.425 22.511 13.202 22.511 12.978V 11.022C 22.508 10.57 22.328 10.136 22.008 9.816C 21.686 9.495 21.253 9.314 20.8 9.311ZM 21.044 12.978C 21.044 13.043 21.019 13.105 20.973 13.15C 20.927 13.196 20.865 13.222 20.8 13.222H 13.222V 20.8C 13.222 20.865 13.196 20.927 13.15 20.973C 13.105 21.019 13.043 21.044 12.978 21.044H 11.022C 10.957 21.044 10.895 21.019 10.85 20.973C 10.804 20.927 10.778 20.865 10.778 20.8V 13.222H 3.2C 3.135 13.222 3.073 13.196 3.027 13.15C 2.981 13.105 2.956 13.043 2.956 12.978V 11.022C 2.956 10.957 2.981 10.895 3.027 10.85C 3.073 10.804 3.135 10.778 3.2 10.778H 10.778V 3.2C 10.778 3.135 10.804 3.073 10.85 3.027C 10.895 2.981 10.957 2.956 11.022 2.956H 12.978C 13.043 2.956 13.105 2.981 13.15 3.027C 13.196 3.073 13.222 3.135 13.222 3.2V 10.778H 20.8C 20.865 10.778 20.927 10.804 20.973 10.85C 21.019 10.895 21.044 10.957 21.044 11.022V 12.978Z"
            fill="currentColor"
            variants={PATH_VARIANTS}
          />
        </svg>
      </motion.div>
    );
  }
);

PlusOutlineIcon.displayName = "PlusOutlineIcon";

export { PlusOutlineIcon };
